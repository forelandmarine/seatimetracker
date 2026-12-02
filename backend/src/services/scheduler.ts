import { eq, and, desc, isNotNull, lte, gte, lt, isNull, sql, inArray, ne, or, like } from 'drizzle-orm';
import { formatHoursMinutes } from '../utils/duration.js';
import * as schema from '../db/schema.js';
import * as authSchema from '../db/auth-schema.js';
import type { App } from '../index.js';
import { fetchVesselAISDataWithFallback, AIS_NOT_FOUND } from '../routes/ais.js';
import { processNotificationSchedules } from '../routes/notifications.js';
import { isSubscriptionActive as checkSubscriptionActive } from '../utils/subscription.js';
import { fetchRevenueCatSubscription } from '../routes/subscription.js';
import { sendDay3Email, sendDay7Email } from '../utils/welcomeEmail.js';
import { classifyFixForStorage } from '../utils/seaAreas/classifyFix.js';
import { enrichEntryClassification } from '../utils/seaAreas/enrichEntry.js';
import { classifyActivity, hasArrivedAtDestination, latestEntryOnDay, overlappingPredecessor, resolveDestinationPort, shouldCloseVoyageAtStop } from '../utils/voyageState.js';
import { sendPushToUser } from '../utils/push.js';
import { processHistoryImports } from './historyImport.js';
import { processPassageRefinements } from './passageRefinement.js';
import { processReferrals } from './referrals.js';
import { extendableStatuses, isCommercialSector, newLiveEntryStatus } from '../utils/passageRefinement.js';
import { isInShiftMode } from './shifts.js';
import { assessFixFreshness, loadPriorChecks } from '../utils/aisFreshness.js';
import { passageAcrossGap, subtractIntervals, positionAt, gapNote, gapWindowAction, GAP_NOTE_PREFIX, GAP_MIN_HOURS, type GapPassage } from '../utils/aisGap.js';

const SCHEDULER_CHECK_INTERVAL_MS = 60 * 1000; // Check every minute
const LOCATION_CHANGE_THRESHOLD = 0.1; // degrees (latitude/longitude)
// When a task is skipped because its owner's subscription has lapsed, push its
// next_run out by this many hours instead of leaving it perpetually due. Without
// this the scheduler re-selects the task every minute and re-queries RevenueCat
// every minute for a user who has already lapsed. 12h still auto-resumes
// promptly if the user renews.
const INACTIVE_RECHECK_HOURS = 12;
// While a user is off board, at most one "your vessel is underway" push per this many hours.
const UNDERWAY_ALERT_COOLDOWN_HOURS = 24;

let schedulerInterval: NodeJS.Timeout | null = null;
let isSchedulerRunning = false;

/**
 * Start the background scheduler for periodic vessel position checks
 */
export async function startScheduler(app: App): Promise<void> {
  if (schedulerInterval) {
    app.logger.warn('Scheduler is already running');
    return;
  }

  app.logger.info('Starting automatic vessel position scheduler');

  // Run the scheduler immediately on startup
  await runSchedulerIteration(app);

  // Then schedule it to run every minute
  schedulerInterval = setInterval(async () => {
    await runSchedulerIteration(app);
  }, SCHEDULER_CHECK_INTERVAL_MS);

  app.logger.info('Scheduler started - will check for due tasks every minute');
}

/**
 * Stop the background scheduler
 */
export function stopScheduler(app: App): void {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
    app.logger.info('Scheduler stopped');
  }
}

/**
 * Run a single scheduler iteration - check for due tasks
 */
/**
 * Process the welcome email drip sequence.
 *
 * Sends the day-3 email to users created 3-4 days ago, and the day-7 email
 * (Lightship, which is marketing) to users created 7-8 days ago who opted in
 * to marketing email.
 *
 * Each send is claimed in the database first (day3_email_sent_at /
 * day7_email_sent_at set only while still null), so a restart, or two
 * instances overlapping during a deploy, can't send the same email twice.
 * A failed send releases the claim so the next iteration can retry.
 */
export async function processDripEmails(app: App): Promise<void> {
  const now = new Date();
  const day = 24 * 60 * 60 * 1000;

  const drips = [
    {
      label: 'Day-3',
      column: authSchema.user.day3_email_sent_at,
      key: 'day3_email_sent_at' as const,
      from: new Date(now.getTime() - 4 * day),
      to: new Date(now.getTime() - 3 * day),
      marketingOnly: false,
      send: (u: typeof authSchema.user.$inferSelect) => sendDay3Email({ email: u.email, name: u.name }, app.logger),
    },
    {
      label: 'Day-7',
      column: authSchema.user.day7_email_sent_at,
      key: 'day7_email_sent_at' as const,
      from: new Date(now.getTime() - 8 * day),
      to: new Date(now.getTime() - 7 * day),
      marketingOnly: true,
      send: (u: typeof authSchema.user.$inferSelect) =>
        sendDay7Email({ email: u.email, name: u.name, userId: u.id }, app.logger),
    },
  ];

  for (const drip of drips) {
    const users = await app.db
      .select()
      .from(authSchema.user)
      .where(
        and(
          gte(authSchema.user.createdAt, drip.from),
          lte(authSchema.user.createdAt, drip.to),
          isNull(drip.column),
          drip.marketingOnly ? eq(authSchema.user.marketing_consent, true) : undefined
        )
      );

    for (const u of users) {
      if (!u.email) continue;
      const claimed = await app.db
        .update(authSchema.user)
        .set({ [drip.key]: new Date() })
        .where(and(eq(authSchema.user.id, u.id), isNull(drip.column)))
        .returning({ id: authSchema.user.id });
      if (claimed.length === 0) continue; // another instance got there first

      let sent = false;
      try {
        const result = await drip.send(u);
        sent = result.success;
        if (sent) app.logger.info({ userId: u.id, email: u.email }, `${drip.label} drip email sent`);
        else app.logger.warn({ userId: u.id, error: result.error }, `${drip.label} email failed`);
      } catch (err) {
        app.logger.warn({ err, userId: u.id }, `${drip.label} email failed`);
      }
      if (!sent) {
        await app.db.update(authSchema.user).set({ [drip.key]: null }).where(eq(authSchema.user.id, u.id));
      }
    }
  }
}

async function runSchedulerIteration(app: App): Promise<void> {
  if (isSchedulerRunning) {
    app.logger.debug('Scheduler iteration already in progress, skipping');
    return;
  }

  isSchedulerRunning = true;

  try {
    const now = new Date();
    app.logger.debug(`Scheduler iteration at ${now.toISOString()}`);

    // Process notification schedules
    try {
      await processNotificationSchedules(app);
    } catch (error) {
      app.logger.error({ err: error }, 'Error processing notification schedules');
    }

    // Process welcome email drip sequence (day 3 and day 7)
    try {
      await processDripEmails(app);
    } catch (error) {
      app.logger.error({ err: error }, 'Error processing drip emails');
    }

    // AIS history imports (paid): at most one Datalastic call per iteration
    try {
      await processHistoryImports(app);
    } catch (error) {
      app.logger.error({ err: error }, 'Error processing history imports');
    }

    // Check finished passages against the AIS track before they go to the user
    try {
      await processPassageRefinements(app);
    } catch (error) {
      app.logger.error({ err: error }, 'Error processing passage refinements');
    }

    // Referral rewards: look for referred friends' first payments (throttled to every 10 min)
    try {
      await processReferrals(app);
    } catch (error) {
      app.logger.error({ err: error }, 'Error processing referrals');
    }

    // Find all due scheduled tasks that are active AND for active vessels only
    app.logger.debug(
      { currentTime: now.toISOString() },
      'Querying for due AIS check tasks where: task_type=ais_check AND task.is_active=true AND vessel.is_active=true AND next_run <= now'
    );

    const dueTasks = await app.db
      .select({
        task: schema.scheduled_tasks,
        vessel: schema.vessels,
        user: authSchema.user,
      })
      .from(schema.scheduled_tasks)
      .innerJoin(schema.vessels, eq(schema.vessels.id, schema.scheduled_tasks.vessel_id))
      .innerJoin(authSchema.user, eq(authSchema.user.id, schema.vessels.user_id))
      .where(
        and(
          eq(schema.scheduled_tasks.task_type, 'ais_check'),
          eq(schema.scheduled_tasks.is_active, true),
          eq(schema.vessels.is_active, true),
          lte(schema.scheduled_tasks.next_run, now)
        )
      );

    app.logger.debug(
      {
        queriedTime: now.toISOString(),
        foundDueTasks: dueTasks.length,
        tasks: dueTasks.map(({ task, vessel, user }) => ({
          taskId: task.id,
          vesselId: vessel.id,
          vesselName: vessel.vessel_name,
          mmsi: vessel.mmsi,
          userId: vessel.user_id,
          subscriptionStatus: (user as any).subscription_status || 'inactive',
          subscriptionExpiresAt: (user as any).subscription_expires_at?.toISOString() || null,
          nextRun: task.next_run.toISOString(),
          isDue: task.next_run <= now,
        })),
      },
      `Query result: found ${dueTasks.length} due AIS check task(s) for active vessels`
    );

    // Filter tasks by subscription status using the shared helper
    const activeSubscriptionTasks = dueTasks.filter(({ user }) => {
      const u = user as any;
      return checkSubscriptionActive(u.subscription_status, u.subscription_expires_at);
    });

    const inactiveSubscriptionTasks = dueTasks.filter(({ user }) => {
      const u = user as any;
      return !checkSubscriptionActive(u.subscription_status, u.subscription_expires_at);
    });

    // Re-verify inactive subscriptions with RevenueCat as a backstop.
    // This catches cases where the frontend sync failed or webhooks were missed.
    if (inactiveSubscriptionTasks.length > 0) {
      for (const { task, vessel, user } of inactiveSubscriptionTasks) {
        const u = user as any;
        const customerId = u.revenuecat_customer_id || u.id;
        try {
          const rcData = await fetchRevenueCatSubscription(customerId);
          if (rcData?.active) {
            // RevenueCat says active — update the DB and move to active list
            await app.db
              .update(authSchema.user)
              .set({
                subscription_status: rcData.trialEndsAt && rcData.trialEndsAt > new Date() ? 'trial' : 'active',
                subscription_expires_at: rcData.expiresAt,
                subscription_product_id: rcData.productId,
                revenuecat_customer_id: customerId,
                updatedAt: new Date(),
              })
              .where(eq(authSchema.user.id, u.id));

            app.logger.info(
              { userId: u.id, vesselId: vessel.id, customerId },
              'Scheduler re-sync: subscription confirmed active via RevenueCat — resuming AIS checks'
            );
            activeSubscriptionTasks.push({ task, vessel, user });
          } else {
            app.logger.debug(
              { userId: u.id, vesselId: vessel.id, status: u.subscription_status },
              'Scheduler re-sync: subscription still inactive in RevenueCat'
            );
          }
        } catch (rcErr) {
          app.logger.debug(
            { userId: u.id, err: rcErr },
            'Scheduler re-sync: failed to verify with RevenueCat, skipping'
          );
        }
      }

      // Recalculate inactive after re-sync
      const stillInactive = inactiveSubscriptionTasks.filter(({ user }) => {
        const u = user as any;
        return !activeSubscriptionTasks.some(a => (a.user as any).id === u.id);
      });

      if (stillInactive.length > 0) {
        app.logger.info(
          {
            skippedTaskCount: stillInactive.length,
            tasks: stillInactive.map(({ task, vessel, user }) => ({
              taskId: task.id,
              vesselId: vessel.id,
              vesselName: vessel.vessel_name,
              userId: vessel.user_id,
              subscriptionStatus: (user as any).subscription_status || 'inactive',
            })),
          },
          `Skipping ${stillInactive.length} task(s) due to inactive subscription (vessels remain active for auto-resume)`
        );

        // Throttle skipped tasks: advance next_run so we don't re-select them
        // (and re-hit RevenueCat) every minute. They still auto-resume within
        // INACTIVE_RECHECK_HOURS if the user renews. Also reconcile the stale
        // subscription_status label to 'expired' where the expiry has genuinely
        // passed, so the stored status matches reality.
        const reconciledUserIds = new Set<string>();
        for (const { task, user } of stillInactive) {
          await updateScheduledTaskNextRun(app, task.id, String(INACTIVE_RECHECK_HOURS), null);

          const u = user as any;
          const expiresAt = u.subscription_expires_at ? new Date(u.subscription_expires_at) : null;
          const isPastExpiry = expiresAt != null && !isNaN(expiresAt.getTime()) && expiresAt <= now;
          if (
            isPastExpiry &&
            (u.subscription_status === 'active' || u.subscription_status === 'trial') &&
            !reconciledUserIds.has(u.id)
          ) {
            reconciledUserIds.add(u.id);
            try {
              await app.db
                .update(authSchema.user)
                .set({ subscription_status: 'expired', updatedAt: new Date() })
                .where(eq(authSchema.user.id, u.id));
              app.logger.info(
                { userId: u.id, previousStatus: u.subscription_status, expiredAt: expiresAt.toISOString() },
                'Reconciled stale subscription_status to expired (expiry already passed, RevenueCat confirms lapsed)'
              );
            } catch (reconcileErr) {
              app.logger.warn({ err: reconcileErr, userId: u.id }, 'Failed to reconcile subscription_status to expired (non-critical)');
            }
          }
        }
      }
    }

    // Log which vessels are being checked
    if (activeSubscriptionTasks.length > 0) {
      const vesselsList = activeSubscriptionTasks.map(({ vessel }) => `${vessel.vessel_name} (MMSI: ${vessel.mmsi}, user: ${vessel.user_id})`).join('; ');
      app.logger.debug(
        { vesselCount: activeSubscriptionTasks.length, vessels: vesselsList },
        `Checking positions for vessels: ${vesselsList}`
      );
    }

    if (activeSubscriptionTasks.length === 0) {
      app.logger.debug('No due AIS check tasks found for active vessels with active subscriptions');
      return;
    }

    app.logger.info(
      { taskCount: activeSubscriptionTasks.length, timestamp: now.toISOString() },
      `Found ${activeSubscriptionTasks.length} due AIS check task(s) for active vessels with active subscriptions - checking vessel positions every 2 hours`
    );

    // Process each due task and track results
    let processedSuccessfully = 0;
    let processedWithErrors = 0;

    // Process each due task
    for (const { task, vessel, user } of activeSubscriptionTasks) {
      try {
        app.logger.info(
          {
            taskId: task.id,
            vesselId: vessel.id,
            vesselName: vessel.vessel_name,
            mmsi: vessel.mmsi,
            userId: vessel.user_id,
            taskUserId: task.user_id,
            interval: task.interval_hours,
          },
          `Executing AIS check task for vessel ${vessel.vessel_name} (MMSI: ${vessel.mmsi}) for user ${vessel.user_id} with ${task.interval_hours}-hour interval`
        );

        await processScheduledTask(app, task, vessel, user);
        processedSuccessfully++;
      } catch (error) {
        processedWithErrors++;
        app.logger.error(
          { err: error, taskId: task.id, vesselId: vessel.id, mmsi: vessel.mmsi },
          `Error processing scheduled task for vessel ${vessel.vessel_name} (MMSI: ${vessel.mmsi})`
        );
      }
    }

    // Log summary of scheduler iteration
    app.logger.info(
      {
        totalTasksFound: dueTasks.length,
        tasksWithActiveSubscription: activeSubscriptionTasks.length,
        tasksSkippedInactiveSubscription: inactiveSubscriptionTasks.length,
        processedSuccessfully,
        processedWithErrors,
        completionRate: activeSubscriptionTasks.length > 0 ? `${Math.round((processedSuccessfully / activeSubscriptionTasks.length) * 100)}%` : 'N/A',
        iterationTime: now.toISOString(),
      },
      `Scheduler iteration complete: ${dueTasks.length} tasks found, ${inactiveSubscriptionTasks.length} skipped (inactive subscription), ${activeSubscriptionTasks.length} active, ${processedSuccessfully} processed successfully, ${processedWithErrors} failed`
    );
  } catch (error) {
    app.logger.error({ err: error }, 'Error in scheduler iteration');
  } finally {
    isSchedulerRunning = false;
  }
}

/**
 * Update the scheduled task's next_run time
 */
/**
 * Adaptive interval: shorter checks when underway, longer when stationary.
 * Saves API credits and gives sub-hour resolution to active voyages.
 *
 * - Underway (moving): 30 minutes, whether or not passage refinement is on, so the
 *   live position stays fresh
 * - Stationary in port: 6 hours
 * - Default (no movement data yet): use task's configured interval
 */
function computeNextRunInterval(
  defaultIntervalHours: string,
  isMoving: boolean | null
): number {
  if (isMoving === true) {
    return 0.5; // 30 minutes
  }
  if (isMoving === false) {
    return 6; // 6 hours
  }
  return parseInt(defaultIntervalHours) || 2;
}

async function updateScheduledTaskNextRun(
  app: App,
  taskId: string,
  intervalHours: string,
  isMoving: boolean | null = null
): Promise<void> {
  try {
    const checkTime = new Date();
    const intervalHoursNum = computeNextRunInterval(intervalHours, isMoving);
    const nextRunTime = new Date(checkTime.getTime() + intervalHoursNum * 60 * 60 * 1000);

    await app.db
      .update(schema.scheduled_tasks)
      .set({
        last_run: checkTime,
        next_run: nextRunTime,
      })
      .where(eq(schema.scheduled_tasks.id, taskId));

    app.logger.debug(
      {
        taskId,
        lastRun: checkTime.toISOString(),
        nextRun: nextRunTime.toISOString(),
        intervalHours: intervalHoursNum,
        isMoving,
      },
      `Updated scheduled task next_run time (${intervalHoursNum}h interval, isMoving=${isMoving})`
    );
  } catch (error) {
    app.logger.error(
      { err: error, taskId },
      `Failed to update scheduled task next_run time`
    );
  }
}

/**
 * Process a single scheduled task
 */
async function processScheduledTask(
  app: App,
  task: typeof schema.scheduled_tasks.$inferSelect,
  vessel: typeof schema.vessels.$inferSelect,
  user: typeof authSchema.user.$inferSelect
): Promise<void> {
  const { id: taskId, vessel_id: vesselId, interval_hours, next_run } = task;
  const { vessel_name, mmsi, id, is_active, user_id } = vessel;
  // Passages detected while the user is off board are stored hidden until claimed.
  const entryStatus = user.on_board === false ? 'off_board' : 'pending';

  app.logger.info(
    {
      taskId,
      vesselId,
      vesselName: vessel_name,
      mmsi,
      userId: user_id,
      isActive: is_active,
      scheduledFor: next_run.toISOString(),
    },
    `Processing scheduled AIS check for active vessel ${vessel_name} (MMSI: ${mmsi}) for user ${user_id}: checking 2-hour position window`
  );

  // Check if at least one API key is configured
  const hasApiKeys = process.env.DATALASTIC_API_KEY || process.env.MYSHIPTRACKING_API_KEY || process.env.BASE44_API_KEY;
  if (!hasApiKeys) {
    app.logger.warn('No AIS API keys configured, skipping task execution');
    return;
  }

  // Fetch current vessel AIS data using fallback chain: Datalastic → MyShipTracking → Base44
  const { data: ais_data, apiSource } = await fetchVesselAISDataWithFallback(mmsi, app.logger, vesselId, app, user_id, true);

  if (ais_data.error) {
    app.logger.warn(
      { error: ais_data.error, taskId, vesselId, mmsi },
      `Failed to fetch AIS data for scheduled task: ${taskId}, vessel=${vessel_name} (MMSI: ${mmsi})`
    );
    // Still update the task's next_run time even on fetch error. Outages retry in
    // 1 hour; an MMSI AIS doesn't know won't fix itself soon, so retry in 6.
    await updateScheduledTaskNextRun(app, taskId, ais_data.error === AIS_NOT_FOUND ? '6' : '1', null);
    return;
  }

  // Store the AIS check result
  const check_time = new Date();

  // Stale AIS guard: a frozen "last known" fix that still reports underway speed
  // must not keep the vessel on the underway poll or feed the passage rules.
  const freshFixTime = ais_data.timestamp_from_provider ? ais_data.timestamp : null;
  const freshness = assessFixFreshness({
    now: check_time,
    speedKnots: ais_data.speed_knots,
    latitude: ais_data.latitude,
    longitude: ais_data.longitude,
    fixTime: freshFixTime,
    priorChecks: await loadPriorChecks(app, vesselId),
  });
  const effectivelyMoving = ais_data.is_moving && !freshness.stale;
  if (freshness.stale) {
    app.logger.warn(
      {
        taskId,
        vesselId,
        mmsi,
        reason: freshness.reason,
        staleSince: freshness.staleSince?.toISOString(),
        fixTime: ais_data.timestamp?.toISOString?.() ?? null,
        speed: ais_data.speed_knots,
        latitude: ais_data.latitude,
        longitude: ais_data.longitude,
        pollHours: freshness.pollHours,
      },
      `Stale AIS for ${vessel_name} (MMSI: ${mmsi}): ${ais_data.speed_knots} kn reported but no fresh fix since ${freshness.staleSince?.toISOString()} (${freshness.reason}); treating as not underway, next check in ${freshness.pollHours}h`
    );
  }

  app.logger.debug(
    {
      taskId,
      vesselId,
      mmsi,
      userId: user_id,
      checkTime: check_time.toISOString(),
      isMoving: ais_data.is_moving,
      speed: ais_data.speed_knots,
      latitude: ais_data.latitude,
      longitude: ais_data.longitude,
    },
    `[2-HOUR OBSERVATION] About to insert AIS check with location data for vessel ${vessel_name} (MMSI: ${mmsi}): lat=${ais_data.latitude}, lng=${ais_data.longitude}, speed=${ais_data.speed_knots}kts, moving=${ais_data.is_moving}`
  );

  let ais_check: typeof schema.ais_checks.$inferSelect | null = null;
  let insertError: Error | null = null;

  // CTV/workboat prep — flag-gated, null-safe, never throws (returns {} when off).
  const seaArea = classifyFixForStorage(ais_data.latitude, ais_data.longitude, check_time);

  try {
    const insertResult = await app.db
      .insert(schema.ais_checks)
      .values({
        user_id: user_id,
        vessel_id: vesselId,
        check_time,
        is_moving: ais_data.is_moving,
        speed_knots: ais_data.speed_knots !== null ? String(ais_data.speed_knots) : null,
        latitude: ais_data.latitude !== null ? String(ais_data.latitude) : null,
        longitude: ais_data.longitude !== null ? String(ais_data.longitude) : null,
        course: ais_data.course !== null && ais_data.course !== undefined ? String(ais_data.course) : null,
        heading: ais_data.heading !== null && ais_data.heading !== undefined ? String(ais_data.heading) : null,
        nav_status: ais_data.status ?? null,
        destination: ais_data.destination ?? null,
        eta: ais_data.eta ?? null,
        api_source: apiSource,
        ...seaArea,
      })
      .returning();

    if (!insertResult || insertResult.length === 0) {
      app.logger.error(
        { taskId, vesselId, mmsi },
        `AIS check insert returned no results for vessel ${vessel_name} (MMSI: ${mmsi})`
      );
      insertError = new Error('Insert returned no results');
    } else {
      ais_check = insertResult[0];

      app.logger.info(
        {
          taskId,
          vesselId,
          mmsi,
          checkId: ais_check.id,
          isMoving: ais_data.is_moving,
          speed: ais_data.speed_knots,
          latitude: ais_data.latitude,
          longitude: ais_data.longitude,
          checkTime: ais_check.check_time.toISOString(),
          apiSource,
        },
        `AIS check inserted successfully for vessel ${vessel_name} (MMSI: ${mmsi}): checkId=${ais_check.id}, is_moving=${ais_data.is_moving}, speed=${ais_data.speed_knots} knots, lat=${ais_data.latitude}, lng=${ais_data.longitude}, api_source=${apiSource}, time=${ais_check.check_time.toISOString()}`
      );
    }
  } catch (err) {
    insertError = err instanceof Error ? err : new Error(String(err));
    app.logger.error(
      {
        err: insertError,
        taskId,
        vesselId,
        mmsi,
        userId: user_id,
        checkTime: check_time.toISOString(),
      },
      `Failed to insert AIS check for vessel ${vessel_name} (MMSI: ${mmsi})`
    );
  }

  // Update ais_query_timestamps so manual user checks respect the rate limit
  // (previously only the HTTP endpoint wrote this, so a user could re-check
  // immediately after a scheduled check completed)
  if (ais_check) {
    try {
      const existingTs = await app.db
        .select()
        .from(schema.ais_query_timestamps)
        .where(and(
          eq(schema.ais_query_timestamps.vessel_id, vesselId),
          eq(schema.ais_query_timestamps.user_id, user_id)
        ));

      if (existingTs.length > 0) {
        await app.db
          .update(schema.ais_query_timestamps)
          .set({ last_query_time: check_time })
          .where(eq(schema.ais_query_timestamps.id, existingTs[0].id));
      } else {
        await app.db
          .insert(schema.ais_query_timestamps)
          .values({ vessel_id: vesselId, user_id: user_id, last_query_time: check_time });
      }
    } catch (tsError) {
      app.logger.warn({ err: tsError, vesselId }, 'Failed to update ais_query_timestamps from scheduler (non-critical)');
    }
  }

  // Handle sea time entry lifecycle based on movement analysis (only if AIS check was successful)
  if (ais_check) {
    // A commercial user who logs shifts has those as their record: no AIS passage
    // is logged to them (see services/shifts.ts).
    const shiftMode = user_id ? await isInShiftMode(app, user_id, user.vessel_sector) : false;
    if (shiftMode) {
      app.logger.info({ vesselId, userId: user_id }, 'Shift mode: AIS passage tracking skipped');
    } else if (freshness.stale && freshness.samePositionAsLastCheck) {
      // A stale fix on an unchanged position carries no new information about the
      // passage: the vessel is where it was at its last real fix, and extending the
      // entry to this check would only add time it can't vouch for. A stale fix
      // with a NEW position (real movement reported late) is handled as usual.
      app.logger.info({ vesselId, mmsi }, 'Stale AIS: passage handling skipped for this check');
    } else {
      // First a passage across an AIS gap (vessel reappearing after hours out of coverage)
      const gapHandled = await handleAisGap(
        app, vessel, vesselId, vessel_name, mmsi, user_id, ais_check, freshFixTime, !freshness.stale, entryStatus, user.vessel_sector
      );

      // Then regular 2-hour window detections, unless the gap logic has this window
      if (!gapHandled) await handleSeaTimeEntries(app, vessel, vesselId, vessel_name, mmsi, ais_data.is_moving, check_time, taskId, user_id, entryStatus, user.vessel_sector);
    }

    if (effectivelyMoving && user.on_board === false) {
      await maybeSendUnderwayAlert(app, user, vessel_name, check_time);
    }
  }

  // Adaptive interval: shorter checks when underway, longer when stationary.
  // 30 min when moving, 6 hours when stationary, default otherwise. Stale data
  // gets its own rate (2 h, then 6 h once it is a day old).
  const adaptiveIntervalHours = freshness.stale && freshness.pollHours !== null
    ? freshness.pollHours
    : computeNextRunInterval(interval_hours, ais_data.is_moving ?? null);
  const nextRunTime = new Date(check_time.getTime() + adaptiveIntervalHours * 60 * 60 * 1000);
  const intervalHours = adaptiveIntervalHours;

  app.logger.debug(
    {
      taskId,
      vesselId,
      mmsi,
      currentTime: check_time.toISOString(),
      intervalHours,
      nextRunTime: nextRunTime.toISOString(),
    },
    `Updating scheduled task: last_run=${check_time.toISOString()}, next_run=${nextRunTime.toISOString()}`
  );

  let taskUpdateSuccess = false;
  try {
    const updateResult = await app.db
      .update(schema.scheduled_tasks)
      .set({
        last_run: check_time,
        next_run: nextRunTime,
      })
      .where(eq(schema.scheduled_tasks.id, taskId))
      .returning();

    if (!updateResult || updateResult.length === 0) {
      app.logger.warn(
        { taskId, vesselId, mmsi },
        `Task update returned no results but may have succeeded`
      );
    } else {
      taskUpdateSuccess = true;
      app.logger.debug(
        { taskId, vesselId, mmsi, nextRun: nextRunTime.toISOString() },
        `Scheduled task updated successfully`
      );
    }
  } catch (updateError) {
    app.logger.error(
      {
        err: updateError,
        taskId,
        vesselId,
        mmsi,
      },
      `Failed to update scheduled task for vessel ${vessel_name} (MMSI: ${mmsi})`
    );
  }

  const successStatus = ais_check ? 'with AIS check' : 'without AIS check (insert failed)';
  app.logger.info(
    {
      taskId,
      vesselId,
      mmsi,
      vesselName: vessel_name,
      userId: user_id,
      lastRun: check_time.toISOString(),
      nextRun: nextRunTime.toISOString(),
      interval: intervalHours,
      aisCheckInserted: ais_check ? ais_check.id : 'failed',
      taskUpdateSuccess,
    },
    `Scheduled task complete for vessel ${vessel_name} (MMSI: ${mmsi}) ${successStatus}: next 2-hour position check at ${nextRunTime.toISOString()}`
  );
}

/**
 * Calculate great circle distance between two coordinates using Haversine formula
 * Returns distance in Nautical Miles
 *
 * Formula: distance = 2 * R * asin(sqrt(sin²(Δlat/2) + cos(lat1) * cos(lat2) * sin²(Δlon/2)))
 * R = 3440.065 nautical miles (Earth's radius)
 */
function calculateDistanceNauticalMiles(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const EARTH_RADIUS_NM = 3440.065; // Nautical miles

  // Convert degrees to radians
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const lat1Rad = lat1 * (Math.PI / 180);
  const lat2Rad = lat2 * (Math.PI / 180);

  // Haversine formula
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1Rad) * Math.cos(lat2Rad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.asin(Math.sqrt(a));
  const distance = EARTH_RADIUS_NM * c;

  // Round to 2 decimal places
  return Math.round(distance * 100) / 100;
}

/**
 * Helper function to extract calendar day (YYYY-MM-DD) from a date
 */
function getCalendarDay(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Passages across an AIS gap (see utils/aisGap.ts).
 *
 * On the check where a vessel reappears at a new position after holding its old
 * one for hours, log what it did in between: the whole gap for a crossing, or an
 * estimated arrival or departure. Then, until the two-hour look-back of
 * handleSeaTimeEntries has moved past the gap (it would still compare with the
 * pre-gap position and see a jump of hundreds of miles), keep the gap entry
 * running to each fresh underway check here instead.
 *
 * Returns true when this check's live window is handled here, so
 * handleSeaTimeEntries must not run for it.
 */
async function handleAisGap(
  app: App,
  vessel: typeof schema.vessels.$inferSelect,
  vesselId: string,
  vessel_name: string,
  mmsi: string,
  userId: string,
  currentCheck: typeof schema.ais_checks.$inferSelect,
  fixTime: Date | null,
  currentIsFresh: boolean,
  entryStatus: 'pending' | 'off_board',
  userSector?: string | null
): Promise<boolean> {
  try {
    const num = (v: unknown) => (v != null ? parseFloat(String(v)) : NaN);
    const samePos = (aLat: unknown, aLon: unknown, bLat: unknown, bLon: unknown) =>
      Math.abs(num(aLat) - num(bLat)) <= 0.00001 && Math.abs(num(aLon) - num(bLon)) <= 0.00001;
    const curLat = num(currentCheck.latitude);
    const curLon = num(currentCheck.longitude);
    if (isNaN(curLat) || isNaN(curLon) || (curLat === 0 && curLon === 0)) return false;
    const curSpeed = currentCheck.speed_knots != null ? parseFloat(String(currentCheck.speed_knots)) : null;

    const [prev] = await app.db
      .select()
      .from(schema.ais_checks)
      .where(and(eq(schema.ais_checks.vessel_id, vesselId), lt(schema.ais_checks.check_time, currentCheck.check_time)))
      .orderBy(desc(schema.ais_checks.check_time))
      .limit(1);
    if (!prev || prev.latitude == null || prev.longitude == null) return false;

    // 1. Reappearance: a new position after the old one was held for hours.
    if (!samePos(prev.latitude, prev.longitude, curLat, curLon)) {
      // The held position was first seen on the check after the last one elsewhere.
      const [elsewhere] = await app.db
        .select({ check_time: schema.ais_checks.check_time })
        .from(schema.ais_checks)
        .where(and(
          eq(schema.ais_checks.vessel_id, vesselId),
          lt(schema.ais_checks.check_time, prev.check_time),
          or(ne(schema.ais_checks.latitude, prev.latitude), ne(schema.ais_checks.longitude, prev.longitude))
        ))
        .orderBy(desc(schema.ais_checks.check_time))
        .limit(1);
      const [firstSeen] = await app.db
        .select({ check_time: schema.ais_checks.check_time })
        .from(schema.ais_checks)
        .where(and(
          eq(schema.ais_checks.vessel_id, vesselId),
          gte(schema.ais_checks.check_time, elsewhere ? new Date(elsewhere.check_time.getTime() + 1) : new Date(0)),
          lte(schema.ais_checks.check_time, prev.check_time)
        ))
        .orderBy(schema.ais_checks.check_time)
        .limit(1);
      const gapStart = firstSeen?.check_time ?? prev.check_time;
      const gapEnd = fixTime && fixTime > gapStart && fixTime <= currentCheck.check_time ? fixTime : currentCheck.check_time;

      const verdict = passageAcrossGap(
        {
          time: gapStart,
          latitude: num(prev.latitude),
          longitude: num(prev.longitude),
          speedKnots: prev.speed_knots != null ? parseFloat(String(prev.speed_knots)) : null,
        },
        { time: gapEnd, latitude: curLat, longitude: curLon, speedKnots: curSpeed }
      );

      if (verdict.passage) {
        const passage = verdict.passage;
        // Underway at the reappearance check: run the entry to it, as live entries do.
        const end = passage.kind === 'arrival' ? passage.end : currentCheck.check_time;
        await createGapEntries(app, vessel, vesselId, vessel_name, userId, { ...passage, end }, gapStart, gapEnd, entryStatus, userSector);
        return true;
      }
      if (gapEnd.getTime() - gapStart.getTime() >= GAP_MIN_HOURS * 3_600_000) {
        app.logger.info(
          { vesselId, mmsi, gapStart: gapStart.toISOString(), gapEnd: gapEnd.toISOString(), reason: verdict.reason },
          `AIS gap for ${vessel_name} not logged as passage: ${verdict.reason}`
        );
      }
    }

    // 2. Just after a logged gap: the two-hour look-back still reaches the
    // pre-gap position. Keep the gap entry running instead.
    const [gapEntry] = await app.db
      .select()
      .from(schema.sea_time_entries)
      .where(and(
        eq(schema.sea_time_entries.vessel_id, vesselId),
        eq(schema.sea_time_entries.user_id, userId),
        ne(schema.sea_time_entries.status, 'rejected'),
        like(schema.sea_time_entries.notes, `${GAP_NOTE_PREFIX}%`),
        gte(schema.sea_time_entries.end_time, new Date(currentCheck.check_time.getTime() - 6 * 3_600_000))
      ))
      .orderBy(desc(schema.sea_time_entries.end_time))
      .limit(1);
    if (!gapEntry?.end_time) return false;
    const [lookBack] = await app.db
      .select()
      .from(schema.ais_checks)
      .where(and(
        eq(schema.ais_checks.vessel_id, vesselId),
        lte(schema.ais_checks.check_time, new Date(currentCheck.check_time.getTime() - 2 * 3_600_000))
      ))
      .orderBy(desc(schema.ais_checks.check_time))
      .limit(1);
    const action = gapWindowAction({
      lookBackAtGapStart: !!lookBack && samePos(lookBack.latitude, lookBack.longitude, gapEntry.start_latitude, gapEntry.start_longitude),
      entryEnd: gapEntry.end_time,
      previousCheckTime: prev.check_time,
      currentIsFresh,
      currentSpeedKnots: curSpeed,
    });
    if (action === 'none') return false;
    if (action === 'extend') {
      const startLat = num(gapEntry.start_latitude);
      const startLon = num(gapEntry.start_longitude);
      const hours = Math.round(((currentCheck.check_time.getTime() - gapEntry.start_time.getTime()) / 3_600_000) * 100) / 100;
      const distanceNm = calculateDistanceNauticalMiles(startLat, startLon, curLat, curLon);
      const [updated] = await app.db
        .update(schema.sea_time_entries)
        .set({
          end_time: currentCheck.check_time,
          end_latitude: String(curLat),
          end_longitude: String(curLon),
          duration_hours: String(hours),
          distance_nm: String(distanceNm),
          mca_compliant: hours >= 4,
        })
        .where(eq(schema.sea_time_entries.id, gapEntry.id))
        .returning();
      if (updated) await enrichEntryClassification(app, updated);
      app.logger.info({ vesselId, mmsi, entryId: gapEntry.id, end: currentCheck.check_time.toISOString() }, `Extended AIS-gap passage for ${vessel_name}`);
    }
    return true;
  } catch (error) {
    app.logger.error({ err: error, vesselId, mmsi }, `AIS gap handling failed for ${vessel_name}`);
    return false;
  }
}

/** Insert the gap passage, minus any time the user already has an entry for. */
async function createGapEntries(
  app: App,
  vessel: typeof schema.vessels.$inferSelect,
  vesselId: string,
  vessel_name: string,
  userId: string,
  passage: GapPassage,
  gapStart: Date,
  gapEnd: Date,
  entryStatus: 'pending' | 'off_board',
  userSector?: string | null
): Promise<void> {
  const existing = await app.db
    .select({
      start_time: schema.sea_time_entries.start_time,
      end_time: schema.sea_time_entries.end_time,
      sea_days: schema.sea_time_entries.sea_days,
    })
    .from(schema.sea_time_entries)
    .where(and(
      eq(schema.sea_time_entries.user_id, userId),
      ne(schema.sea_time_entries.status, 'rejected'),
      lte(schema.sea_time_entries.start_time, passage.end)
    ));
  const DAY_MS = 86_400_000;
  const taken = existing.map((e) => {
    if (e.end_time) return { start: e.start_time, end: e.end_time };
    // Declared day entry (a date and a day count) or an open passage
    if (e.sea_days) {
      const d0 = Date.UTC(e.start_time.getUTCFullYear(), e.start_time.getUTCMonth(), e.start_time.getUTCDate());
      return { start: new Date(d0), end: new Date(d0 + e.sea_days * DAY_MS) };
    }
    return { start: e.start_time, end: new Date() };
  });
  const pieces = subtractIntervals({ start: passage.start, end: passage.end }, taken);
  const commercial = isCommercialSector(vessel.sector, userSector);
  const notes = gapNote(passage, gapStart, gapEnd);

  for (const piece of pieces) {
    const a = positionAt(passage, piece.start);
    const b = positionAt(passage, piece.end);
    const hours = Math.round(((piece.end.getTime() - piece.start.getTime()) / 3_600_000) * 100) / 100;
    const distanceNm = calculateDistanceNauticalMiles(a.latitude, a.longitude, b.latitude, b.longitude);
    const [entry] = await app.db
      .insert(schema.sea_time_entries)
      .values({
        user_id: userId,
        vessel_id: vesselId,
        start_time: piece.start,
        end_time: piece.end,
        duration_hours: String(hours),
        start_latitude: String(a.latitude),
        start_longitude: String(a.longitude),
        end_latitude: String(b.latitude),
        end_longitude: String(b.longitude),
        status: newLiveEntryStatus(entryStatus, commercial),
        service_type: 'actual_sea_service',
        mca_compliant: hours >= 4,
        distance_nm: String(distanceNm),
        is_stationary: false,
        notes,
      })
      .returning();
    if (entry) await enrichEntryClassification(app, entry);
    app.logger.info(
      {
        vesselId,
        userId,
        entryId: entry?.id,
        kind: passage.kind,
        start: piece.start.toISOString(),
        end: piece.end.toISOString(),
        hours,
        distanceNm,
        gapStart: gapStart.toISOString(),
        gapEnd: gapEnd.toISOString(),
      },
      `Logged AIS-gap passage (${passage.kind}) for ${vessel_name}: ${hours} h, ${distanceNm} nm`
    );
  }
  if (pieces.length === 0) {
    app.logger.info({ vesselId, userId, kind: passage.kind }, `AIS-gap passage for ${vessel_name} already covered by the user's entries`);
  }
}

/**
 * Handle sea time entry creation with simplified 2-hour window logic and compounding for same calendar day
 *
 * ALGORITHM:
 * 1. Get current AIS position (from check_time)
 * 2. Get AIS position from 2 hours ago
 * 3. If position difference > 0.1 degrees (latitude or longitude):
 *    a. Check if there's an existing PENDING sea time entry for the same vessel on the same calendar day
 *    b. If YES: EXTEND the existing entry by updating its end_time and end position
 *    c. If NO: CREATE a new pending sea time entry
 * 4. If difference <= 0.1 degrees:
 *    - No entry created (vessel hasn't moved significantly)
 */
async function handleSeaTimeEntries(
  app: App,
  vessel: typeof schema.vessels.$inferSelect,
  vesselId: string,
  vessel_name: string,
  mmsi: string,
  is_moving: boolean,
  check_time: Date,
  taskId: string,
  userId: string,
  entryStatus: 'pending' | 'off_board',
  userSector?: string | null
): Promise<void> {
  // Commercial passages aren't checked against the AIS track (see newLiveEntryStatus)
  const commercial = isCommercialSector(vessel.sector, userSector);
  // Using 2-hour position check interval
  const twoHoursAgo = new Date(check_time.getTime() - 2 * 60 * 60 * 1000);

  const allChecks = await app.db
    .select()
    .from(schema.ais_checks)
    .where(eq(schema.ais_checks.vessel_id, vesselId))
    .orderBy(schema.ais_checks.check_time);

  app.logger.debug(
    { vesselId, mmsi, userId, checkTime: check_time.toISOString(), twoHoursAgoTime: twoHoursAgo.toISOString() },
    `Using 2-hour position check interval for vessel ${vessel_name} (user: ${userId})`
  );

  // Find the most recent check before 2 hours ago
  const oldCheck = allChecks
    .filter(check => check.check_time <= twoHoursAgo)
    .sort((a, b) => new Date(b.check_time).getTime() - new Date(a.check_time).getTime())[0];

  if (!oldCheck) {
    app.logger.debug(
      { vesselId, mmsi, twoHoursAgoTime: twoHoursAgo.toISOString() },
      `No AIS check found from 2 hours ago for vessel ${vessel_name}, skipping entry creation`
    );
    return;
  }

  // Get current check (most recent)
  const currentCheck = allChecks[allChecks.length - 1];

  if (!currentCheck || !oldCheck.latitude || !oldCheck.longitude || !currentCheck.latitude || !currentCheck.longitude) {
    app.logger.debug(
      { vesselId, mmsi },
      `Missing position data for vessel ${vessel_name}, skipping entry creation`
    );
    return;
  }

  // Calculate position difference
  const oldLat = parseFloat(String(oldCheck.latitude));
  const oldLng = parseFloat(String(oldCheck.longitude));
  const currentLat = parseFloat(String(currentCheck.latitude));
  const currentLng = parseFloat(String(currentCheck.longitude));

  // Reject (0,0) coordinates — common AIS error / default value
  if ((oldLat === 0 && oldLng === 0) || (currentLat === 0 && currentLng === 0)) {
    app.logger.warn(
      { vesselId, mmsi, oldLat, oldLng, currentLat, currentLng },
      `Skipping entry: (0,0) coordinates detected — likely bad AIS data`
    );
    return;
  }

  // Reject NaN coordinates
  if (isNaN(oldLat) || isNaN(oldLng) || isNaN(currentLat) || isNaN(currentLng)) {
    app.logger.warn(
      { vesselId, mmsi },
      `Skipping entry: NaN coordinates detected`
    );
    return;
  }

  const latDiff = Math.abs(currentLat - oldLat);
  const lngDiff = Math.abs(currentLng - oldLng);
  let maxDiff = Math.max(latDiff, lngDiff);

  app.logger.info(
    {
      vesselId,
      mmsi,
      oldCheckTime: oldCheck.check_time.toISOString(),
      oldLat,
      oldLng,
      currentCheckTime: currentCheck.check_time.toISOString(),
      currentLat,
      currentLng,
      latDiff: Math.round(latDiff * 10000) / 10000,
      lngDiff: Math.round(lngDiff * 10000) / 10000,
      maxDiff: Math.round(maxDiff * 10000) / 10000,
      movementDetected: maxDiff > LOCATION_CHANGE_THRESHOLD,
    },
    `2-hour window analysis for vessel ${vessel_name}: position change ${Math.round(maxDiff * 10000) / 10000}° (threshold: ${LOCATION_CHANGE_THRESHOLD}°)`
  );

  // No movement detected
  if (maxDiff <= LOCATION_CHANGE_THRESHOLD) {
    app.logger.debug(
      { vesselId, mmsi, positionChange: Math.round(maxDiff * 10000) / 10000 },
      `Vessel ${vessel_name} has not moved significantly (${Math.round(maxDiff * 10000) / 10000}° <= ${LOCATION_CHANGE_THRESHOLD}°), skipping entry creation`
    );
    return;
  }

  // Calculate duration of this 2-hour window
  const durationMs = currentCheck.check_time.getTime() - oldCheck.check_time.getTime();
  let durationHours = Math.round((durationMs / (1000 * 60 * 60)) * 100) / 100;

  // Calculate distance in Nautical Miles using Haversine formula
  let distanceNm = calculateDistanceNauticalMiles(oldLat, oldLng, currentLat, currentLng);

  app.logger.info(
    {
      vesselId,
      mmsi,
      positionChangeDegrees: Math.round(maxDiff * 10000) / 10000,
      distanceNauticalMiles: distanceNm,
      durationHours,
    },
    `Movement detected for vessel ${vessel_name}: ${distanceNm} nm (${Math.round(maxDiff * 10000) / 10000}°) over ${durationHours} hours`
  );

  // VALIDATION: Only create entries if vessel has traveled at least 0.5 nm
  if (distanceNm < 0.5) {
    app.logger.debug(
      { vesselId, mmsi, distanceNm, minimumThreshold: 0.5 },
      `Vessel ${vessel_name} has not traveled enough distance (${distanceNm} nm < 0.5 nm minimum), skipping entry creation`
    );
    return;
  }

  // VALIDATION: Reject implausible distances. A fast yacht does ~30 knots max;
  // in a 2-hour window that's ~60 nm. Allow generous headroom but reject
  // obviously bogus data (e.g., AIS returning 0,0 for one check).
  const MAX_PLAUSIBLE_DISTANCE_NM = 200;
  if (distanceNm > MAX_PLAUSIBLE_DISTANCE_NM) {
    app.logger.warn(
      { vesselId, mmsi, distanceNm, maxPlausible: MAX_PLAUSIBLE_DISTANCE_NM },
      `Vessel ${vessel_name} reported implausible distance (${distanceNm} nm > ${MAX_PLAUSIBLE_DISTANCE_NM} nm max), likely bad AIS data — skipping`
    );
    return;
  }

  // Get calendar day for the old check (start of this observation window)
  const calendarDay = getCalendarDay(oldCheck.check_time);

  app.logger.debug(
    { vesselId, mmsi, userId, calendarDay },
    `Checking for existing pending entry on calendar day ${calendarDay} for user ${userId}`
  );

  // Check if there's an existing PENDING sea time entry for this vessel on the same calendar day
  // (or, while the user is off board, an off-board entry: the two never merge)
  const existingEntries = await app.db
    .select()
    .from(schema.sea_time_entries)
    .where(
      and(
        eq(schema.sea_time_entries.vessel_id, vesselId),
        inArray(schema.sea_time_entries.status, extendableStatuses(entryStatus))
      )
    );

  // The open entry on the same calendar day that ends latest. A day can hold two
  // (a stop ended one passage and a new one began), and the earlier one must not
  // be picked: the stop rule below would close it again on every check and a new
  // entry would be created each time instead of the new passage being extended.
  const sameDayEntry = latestEntryOnDay(existingEntries, calendarDay, getCalendarDay);

  // Anchor rules. If the vessel lay stopped between the end of that entry and
  // the start of this movement window, the stop may have ended the passage:
  // a stop at the destination always does, and a stop elsewhere does once it
  // outlasts the leg before it. In that case this movement starts a new entry
  // rather than stretching the old one across the time spent at anchor or
  // alongside.
  let existingEntryForDay = sameDayEntry;
  if (sameDayEntry?.end_time && !oldCheck.is_moving && oldCheck.check_time > sameDayEntry.end_time) {
    const stoppedHours = (oldCheck.check_time.getTime() - sameDayEntry.end_time.getTime()) / 3_600_000;
    const precedingLegHours = (sameDayEntry.end_time.getTime() - sameDayEntry.start_time.getTime()) / 3_600_000;
    const stopActivity = classifyActivity(
      oldCheck.speed_knots != null ? parseFloat(String(oldCheck.speed_knots)) : null,
      oldCheck.nav_status
    );
    const port = await resolveDestinationPort(oldCheck.destination, { logger: app.logger });
    const arrivedAtDestination = hasArrivedAtDestination(stopActivity, oldLat, oldLng, port);

    if (shouldCloseVoyageAtStop({ arrivedAtDestination, stoppedHours, precedingLegHours })) {
      app.logger.info(
        {
          vesselId,
          mmsi,
          entryId: sameDayEntry.id,
          stopActivity,
          arrivedAtDestination,
          destination: oldCheck.destination,
          stoppedHours: Math.round(stoppedHours * 100) / 100,
          precedingLegHours: Math.round(precedingLegHours * 100) / 100,
        },
        `Passage entry [${sameDayEntry.id}] for ${vessel_name} ended at its last stop (${arrivedAtDestination ? 'arrived at destination' : 'stop outlasted the previous leg'}); new movement starts a new entry`
      );
      existingEntryForDay = undefined;
    }
  }

  if (existingEntryForDay) {
    // EXTEND the existing entry (amalgamate multiple detections)
    try {
      // Calculate total duration from original start_time to current check_time
      const totalDurationMs = currentCheck.check_time.getTime() - existingEntryForDay.start_time.getTime();
      const totalDurationHours = Math.round((totalDurationMs / (1000 * 60 * 60)) * 100) / 100;

      // VALIDATION: Check if total duration is 0 hours
      if (totalDurationHours === 0) {
        app.logger.debug(
          { vesselId, mmsi, userId, entryId: existingEntryForDay.id, totalDurationHours },
          `Skipping entry extension: total duration is 0 hours`
        );
        return;
      }

      // Calculate total distance from entry's original start position to current end position
      let totalDistance = 0;
      if (existingEntryForDay.start_latitude != null && existingEntryForDay.start_longitude != null) {
        const startLat = parseFloat(String(existingEntryForDay.start_latitude));
        const startLng = parseFloat(String(existingEntryForDay.start_longitude));
        // Calculate distance from original start to current end
        totalDistance = calculateDistanceNauticalMiles(startLat, startLng, currentLat, currentLng);
      }

      // VALIDATION: Check if vessel has traveled meaningful distance
      const isStationary = totalDistance < 0.5;

      // Determine MCA compliance based on total duration
      const isMCACompliant = totalDurationHours >= 4.0;

      // Update the existing entry with the new end position and time
      // Notes reflect the complete amalgamated movement across all detections
      const updatedNotes = `Movement detected: vessel moved ${totalDistance} nm over ${totalDurationHours} hours. Multiple detections amalgamated.`;

      const [updated_entry] = await app.db
        .update(schema.sea_time_entries)
        .set({
          end_time: currentCheck.check_time,
          end_latitude: String(currentLat),
          end_longitude: String(currentLng),
          duration_hours: String(totalDurationHours),
          mca_compliant: isMCACompliant,
          distance_nm: String(totalDistance),
          is_stationary: isStationary,
          notes: updatedNotes,
          // Its times change, so a passage already released for review is checked again
          status: existingEntryForDay.status === 'off_board' ? 'off_board' : newLiveEntryStatus(entryStatus, commercial),
        })
        // Only while it is still open: the user may have confirmed or rejected it
        // since it was read above (resolveDestinationPort can take a while).
        .where(
          and(
            eq(schema.sea_time_entries.id, existingEntryForDay.id),
            inArray(schema.sea_time_entries.status, extendableStatuses(entryStatus))
          )
        )
        .returning();
      if (updated_entry) await enrichEntryClassification(app, updated_entry);

      if (!updated_entry) {
        app.logger.info(
          { taskId, vesselId, userId, entryId: existingEntryForDay.id },
          'Entry was reviewed while being extended; leaving it as the user set it'
        );
        return;
      }

      if (!updated_entry) {
        app.logger.info(
          { taskId, vesselId, userId, entryId: existingEntryForDay.id },
          'Entry was reviewed while being extended; leaving it as the user set it'
        );
        return;
      }

      app.logger.info(
        {
          taskId,
          vesselId,
          mmsi,
          userId,
          entryId: existingEntryForDay.id,
          originalStartTime: existingEntryForDay.start_time.toISOString(),
          originalStartPosition: `(${existingEntryForDay.start_latitude}, ${existingEntryForDay.start_longitude})`,
          newEndTime: currentCheck.check_time.toISOString(),
          newEndPosition: `(${currentLat}, ${currentLng})`,
          previousDurationHours: existingEntryForDay.duration_hours != null ? parseFloat(String(existingEntryForDay.duration_hours)) : 0,
          newTotalDurationHours: totalDurationHours,
          mcaCompliant: isMCACompliant,
          totalDistanceNauticalMiles: totalDistance,
          detectionDistanceNm: distanceNm,
          positionChangeDegrees: Math.round(maxDiff * 10000) / 10000,
        },
        `Extended entry [${existingEntryForDay.id}] for vessel ${vessel_name}: now ${totalDurationHours} hours total (MCA compliant: ${isMCACompliant}). Start position: (${existingEntryForDay.start_latitude}, ${existingEntryForDay.start_longitude}) from ${existingEntryForDay.start_time.toISOString()}`
      );
    } catch (error) {
      app.logger.error(
        { err: error, vesselId, mmsi, userId, taskId, entryId: existingEntryForDay.id },
        `Failed to extend sea time entry for vessel ${vessel_name} (user: ${userId})`
      );
    }
  } else {
    // VALIDATION: Check if duration is 0 hours
    if (durationHours === 0) {
      app.logger.debug(
        { vesselId, mmsi, userId, durationHours },
        `Skipping entry creation: duration is 0 hours`
      );
      return;
    }

    // The window opens at the check from about two hours ago, which can sit
    // inside an entry that was extended past it (the previous day's passage runs
    // on past midnight, or checks were hours apart). Start after that entry so
    // the same hours are never logged twice, and add nothing if it already
    // covers the whole window.
    const loggedEntries = await app.db
      .select()
      .from(schema.sea_time_entries)
      .where(
        and(
          eq(schema.sea_time_entries.vessel_id, vesselId),
          ne(schema.sea_time_entries.status, 'rejected')
        )
      );
    const predecessor = overlappingPredecessor(loggedEntries, oldCheck.check_time, currentCheck.check_time);
    if (predecessor === 'covered') {
      app.logger.debug(
        { vesselId, mmsi, userId, windowStart: oldCheck.check_time.toISOString(), windowEnd: currentCheck.check_time.toISOString() },
        `Skipping entry creation: an existing entry already covers this window`
      );
      return;
    }

    let startTime = oldCheck.check_time;
    let startLat = oldLat;
    let startLng = oldLng;
    if (predecessor?.end_time) {
      startTime = predecessor.end_time;
      if (predecessor.end_latitude != null && predecessor.end_longitude != null) {
        startLat = parseFloat(String(predecessor.end_latitude));
        startLng = parseFloat(String(predecessor.end_longitude));
      }
      durationHours = Math.round(((currentCheck.check_time.getTime() - startTime.getTime()) / (1000 * 60 * 60)) * 100) / 100;
      distanceNm = calculateDistanceNauticalMiles(startLat, startLng, currentLat, currentLng);
      maxDiff = Math.max(Math.abs(currentLat - startLat), Math.abs(currentLng - startLng));
      app.logger.info(
        { vesselId, mmsi, userId, predecessorId: predecessor.id, windowStart: oldCheck.check_time.toISOString(), startTime: startTime.toISOString() },
        `New entry for ${vessel_name} starts at the end of entry [${predecessor.id}] instead of overlapping it`
      );
      if (durationHours === 0) return;
    }

    // CREATE a new pending sea time entry
    const notes = `Movement detected: vessel moved ${distanceNm} nm (${Math.round(maxDiff * 10000) / 10000}°) over ${formatHoursMinutes(durationHours)}`;

    // Determine MCA compliance based on duration
    const isMCACompliant = durationHours >= 4.0;

    // Determine if vessel is stationary (distance < 0.5 nm)
    const isStationary = distanceNm < 0.5;

    try {
      const [new_entry] = await app.db
        .insert(schema.sea_time_entries)
        .values({
          user_id: vessel.user_id,
          vessel_id: vesselId,
          start_time: startTime,
          end_time: currentCheck.check_time,
          duration_hours: String(durationHours),
          start_latitude: String(startLat),
          start_longitude: String(startLng),
          end_latitude: String(currentLat),
          end_longitude: String(currentLng),
          status: newLiveEntryStatus(entryStatus, commercial),
          service_type: 'actual_sea_service',
          mca_compliant: isMCACompliant,
          distance_nm: String(distanceNm),
          is_stationary: isStationary,
          notes: notes,
        })
        .returning();
      if (new_entry) await enrichEntryClassification(app, new_entry);

      app.logger.info(
        {
          taskId,
          vesselId,
          mmsi,
          userId,
          entryId: new_entry.id,
          startTime: startTime.toISOString(),
          startPosition: `(${startLat}, ${startLng})`,
          endTime: currentCheck.check_time.toISOString(),
          endPosition: `(${currentLat}, ${currentLng})`,
          durationHours,
          mcaCompliant: isMCACompliant,
          distanceNauticalMiles: distanceNm,
          positionChangeDegrees: Math.round(maxDiff * 10000) / 10000,
          calendarDay,
        },
        `Created entry [${new_entry.id}] for vessel ${vessel_name}: ${durationHours} hours (MCA compliant: ${isMCACompliant}). Start position: (${startLat}, ${startLng}) from ${startTime.toISOString()}`
      );
    } catch (error) {
      app.logger.error(
        { err: error, vesselId, mmsi, userId, taskId },
        `Failed to create sea time entry for vessel ${vessel_name} (user: ${userId})`
      );
    }
  }
}

/**
 * While a user is off board and their vessel gets underway, ask whether they are
 * aboard, so a passage is not lost because they forgot to switch back on board.
 *
 * Quiet until the day before the user's expected return date (if they set one),
 * and at most once per UNDERWAY_ALERT_COOLDOWN_HOURS.
 */
async function maybeSendUnderwayAlert(
  app: App,
  user: typeof authSchema.user.$inferSelect,
  vesselName: string,
  now: Date
): Promise<void> {
  try {
    if (user.expected_return_date) {
      const dayBeforeReturn = new Date(`${user.expected_return_date}T00:00:00Z`);
      dayBeforeReturn.setUTCDate(dayBeforeReturn.getUTCDate() - 1);
      if (now < dayBeforeReturn) return;
    }

    const lastSent = user.underway_alert_sent_at ? new Date(user.underway_alert_sent_at) : null;
    if (lastSent && now.getTime() - lastSent.getTime() < UNDERWAY_ALERT_COOLDOWN_HOURS * 3_600_000) return;

    // Record the attempt first so a slow or failed push never repeats every 30 minutes.
    await app.db
      .update(authSchema.user)
      .set({ underway_alert_sent_at: now })
      .where(eq(authSchema.user.id, user.id));
    user.underway_alert_sent_at = now;

    await sendPushToUser(app, user.id, {
      title: `${vesselName} is underway`,
      body: "Are you on board? Switch on board so this passage counts towards your sea time.",
      data: { type: 'underway_off_board', url: '/(tabs)/(home)' },
    });
  } catch (err) {
    app.logger.warn({ err, userId: user.id }, 'Underway alert failed (non-critical)');
  }
}
