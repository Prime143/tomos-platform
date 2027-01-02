/**
 * TOMOS Corporation — Milestone Evaluation Rollup & Daily 2-Hour Work Quota Engine
 *
 * 1. Small Task / Milestone Evaluations:
 *    Each milestone review saves an entry in `task_evaluations`. The parent task's
 *    overall score automatically rolls up as the average across all milestone reviews
 *    for that task.
 * 2. Daily 2-Hour Minimum / Cap Enforcement:
 *    Every active sprint day (Asia/Kolkata IST) counts up to a 2-hour daily quota
 *    (7200s). Excess hours on one day do not carry over to excuse skipping another day.
 *    Completed past sprint days below 2.0h deduct proportionally up to 3 pts/day
 *    (capped at 20 pts total) and trigger transparent candidate + Lead alerts.
 */

const DAILY_QUOTA_SECONDS = 2 * 60 * 60; // 2 hours/day (7200s)
const POINTS_PER_MISSED_DAY = 3;
const MAX_TOTAL_ATTENDANCE_DEDUCTION = 20;
const SPRINT_LAUNCH_DATE_IST = '2027-01-01';
const IST_OFFSET_MS = 330 * 60 * 1000;

function computeGradeFromScore(rawScore) {
  if (rawScore === null || rawScore === undefined || Number.isNaN(Number(rawScore))) {
    return 'N/A';
  }
  const s = Math.max(0, Math.min(100, Math.round(Number(rawScore))));
  if (s >= 90) return 'A+';
  if (s >= 80) return 'A';
  if (s >= 70) return 'B';
  if (s >= 60) return 'C';
  return 'F';
}

function toIstDateStr(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(String(dateInput));
  if (Number.isNaN(d.getTime())) return null;
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  return ist.toISOString().slice(0, 10);
}

function parseDbUtcToIstDate(sqliteTs) {
  if (!sqliteTs) return null;
  const raw = String(sqliteTs).trim();
  const iso = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`;
  return toIstDateStr(iso);
}

function enumerateDatesInclusive(startDateStr, endDateStr) {
  if (!startDateStr || !endDateStr || startDateStr > endDateStr) return [];
  const dates = [];
  let cursor = new Date(`${startDateStr}T00:00:00Z`);
  const end = new Date(`${endDateStr}T00:00:00Z`);
  let safety = 0;
  while (cursor <= end && safety < 120) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    safety++;
  }
  return dates;
}

function addDaysToDateStr(dateStr, deltaDays) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

async function getCandidateDailyWorkSummary(candidateId, { get, all }, nowDate = new Date()) {
  const todayIst = toIstDateStr(nowDate);
  const yesterdayIst = addDaysToDateStr(todayIst, -1);

  const [candRow, taskBounds, dailyRows] = await Promise.all([
    get('SELECT id, name, created_at, governance_status FROM candidates WHERE id = ?', [candidateId]),
    get(
      `SELECT MIN(created_at) AS first_task_at, COUNT(*) AS task_cnt
       FROM tasks
       WHERE assigned_to = ? AND COALESCE(is_archived, 0) = 0`,
      [candidateId]
    ),
    all(
      `SELECT date(datetime(session_start, '+330 minutes')) AS ist_day,
              COALESCE(SUM(active_seconds), 0) AS logged_seconds
       FROM activity_logs
       WHERE candidate_id = ?
       GROUP BY date(datetime(session_start, '+330 minutes'))
       ORDER BY ist_day ASC`,
      [candidateId]
    )
  ]);

  const byDay = {};
  for (const row of dailyRows || []) {
    if (row.ist_day) {
      byDay[row.ist_day] = Math.max(0, Number(row.logged_seconds || 0));
    }
  }

  const todayLoggedSeconds = byDay[todayIst] || 0;
  const todayCappedSeconds = Math.min(DAILY_QUOTA_SECONDS, todayLoggedSeconds);
  const todayRemainingSeconds = Math.max(0, DAILY_QUOTA_SECONDS - todayLoggedSeconds);

  const hasTasks = Number(taskBounds?.task_cnt || 0) > 0;
  const candCreatedIst = parseDbUtcToIstDate(candRow?.created_at);
  const taskCreatedIst = parseDbUtcToIstDate(taskBounds?.first_task_at);

  let effectiveStart = SPRINT_LAUNCH_DATE_IST;
  if (candCreatedIst && candCreatedIst > effectiveStart) effectiveStart = candCreatedIst;
  if (taskCreatedIst && taskCreatedIst > effectiveStart) effectiveStart = taskCreatedIst;

  const completedDays = hasTasks && (candRow?.governance_status || 'active') === 'active'
    ? enumerateDatesInclusive(effectiveStart, yesterdayIst)
    : [];

  const dayBreakdown = [];
  let rawDeduction = 0;
  let missedDaysCount = 0;
  let metDaysCount = 0;

  for (const day of completedDays) {
    const logged = byDay[day] || 0;
    const capped = Math.min(DAILY_QUOTA_SECONDS, logged);
    const shortfall = Math.max(0, DAILY_QUOTA_SECONDS - capped);
    const ratioMissed = shortfall / DAILY_QUOTA_SECONDS;
    const penalty = shortfall > 0 ? Math.max(1, Math.round(ratioMissed * POINTS_PER_MISSED_DAY)) : 0;

    if (shortfall > 0) {
      missedDaysCount++;
      rawDeduction += penalty;
    } else {
      metDaysCount++;
    }

    dayBreakdown.push({
      date: day,
      logged_seconds: logged,
      capped_seconds: capped,
      target_seconds: DAILY_QUOTA_SECONDS,
      shortfall_seconds: shortfall,
      deduction_pts: penalty,
      met: shortfall === 0
    });
  }

  const totalDeductionPts = Math.min(MAX_TOTAL_ATTENDANCE_DEDUCTION, rawDeduction);

  return {
    daily_target_seconds: DAILY_QUOTA_SECONDS,
    daily_target_hours: 2,
    points_per_missed_day: POINTS_PER_MISSED_DAY,
    max_deduction_cap: MAX_TOTAL_ATTENDANCE_DEDUCTION,
    today_ist: todayIst,
    today_logged_seconds: todayLoggedSeconds,
    today_capped_seconds: todayCappedSeconds,
    today_remaining_seconds: todayRemainingSeconds,
    today_met: todayLoggedSeconds >= DAILY_QUOTA_SECONDS,
    completed_days_checked: completedDays.length,
    met_days_count: metDaysCount,
    missed_days_count: missedDaysCount,
    total_deduction_pts: totalDeductionPts,
    days: dayBreakdown
  };
}

async function recalculateTaskEvaluationRollup(taskId, { get, all, run }) {
  const evals = await all(
    `SELECT id, milestone_label, score, grade, rubric_breakdown, feedback, is_final, created_at
     FROM task_evaluations
     WHERE task_id = ?
     ORDER BY id ASC`,
    [taskId]
  );

  if (!evals || evals.length === 0) {
    return { count: 0, avg_score: null, grade: null, evaluations: [] };
  }

  const sum = evals.reduce((acc, e) => acc + Number(e.score || 0), 0);
  const avgScore = Math.max(0, Math.min(100, Math.round(sum / evals.length)));
  const avgGrade = computeGradeFromScore(avgScore);
  const latest = evals[evals.length - 1];

  await run(
    `UPDATE tasks
     SET score = ?, grade = ?, rubric_breakdown = ?, review_feedback = ?
     WHERE id = ?`,
    [avgScore, avgGrade, latest.rubric_breakdown || null, latest.feedback || null, taskId]
  );

  return {
    count: evals.length,
    avg_score: avgScore,
    grade: avgGrade,
    evaluations: evals
  };
}

async function checkAndAlertDailyShortfalls({ get, all, logAudit, createNotification, sendAlert }, nowDate = new Date()) {
  try {
    const activeCandidates = await all(
      `SELECT id, name FROM candidates WHERE COALESCE(governance_status, 'active') = 'active'`
    );
    if (!activeCandidates || activeCandidates.length === 0) return;

    const istNow = new Date(nowDate.getTime() + IST_OFFSET_MS);
    const istHour = istNow.getUTCHours();

    for (const cand of activeCandidates) {
      const summary = await getCandidateDailyWorkSummary(cand.id, { get, all }, nowDate);

      // 1. Alert & log any newly completed shortfall day (once per candidate per date)
      for (const d of summary.days) {
        if (d.shortfall_seconds <= 0) continue;
        const alreadyAlerted = await get(
          `SELECT id FROM audit_trail
           WHERE candidate_id = ? AND event_type = 'DAILY_WORK_SHORTFALL_ALERT' AND details LIKE ?
           LIMIT 1`,
          [cand.id, `%"date":"${d.date}"%`]
        );
        if (alreadyAlerted) continue;

        const loggedHrs = (d.logged_seconds / 3600).toFixed(2);
        await logAudit(cand.id, 'DAILY_WORK_SHORTFALL_ALERT', {
          date: d.date,
          loggedSeconds: d.logged_seconds,
          targetSeconds: DAILY_QUOTA_SECONDS,
          deductionPts: d.deduction_pts,
          totalDeductionPts: summary.total_deduction_pts
        });

        await createNotification(
          cand.id,
          `Daily 2h Work Quota Shortfall (${d.date})`,
          `You logged ${loggedHrs}h out of the mandatory 2.00h daily cap on ${d.date}. A ${d.deduction_pts}-point deduction has been applied to your overall scorecard (Total deduction: -${summary.total_deduction_pts} pts).`,
          'urgent'
        );

        await sendAlert(
          'Daily 2h Work Quota Shortfall',
          `**${cand.name}** logged **${loggedHrs}h / 2.00h** on **${d.date}** (-${d.deduction_pts} pts applied; cumulative -${summary.total_deduction_pts} pts).`,
          'warning',
          [
            { name: 'Candidate', value: cand.name, inline: true },
            { name: 'Date (IST)', value: d.date, inline: true },
            { name: 'Penalty', value: `-${d.deduction_pts} pts`, inline: true }
          ]
        );
      }

      // 2. Evening reminder at/after 18:00 IST if today's 2.0h cap isn't met yet (once/day)
      if (istHour >= 18 && summary.completed_days_checked >= 0 && !summary.today_met) {
        const hasTasksRow = await get(
          "SELECT 1 AS ok FROM tasks WHERE assigned_to = ? AND status IN ('pending', 'in_progress', 'submitted') LIMIT 1",
          [cand.id]
        );
        if (!hasTasksRow) continue;

        const alreadyReminded = await get(
          `SELECT id FROM audit_trail
           WHERE candidate_id = ? AND event_type = 'DAILY_WORK_REMINDER_ALERT' AND details LIKE ?
           LIMIT 1`,
          [cand.id, `%"date":"${summary.today_ist}"%`]
        );
        if (alreadyReminded) continue;

        const loggedHrs = (summary.today_logged_seconds / 3600).toFixed(2);
        const remHrs = (summary.today_remaining_seconds / 3600).toFixed(2);
        await logAudit(cand.id, 'DAILY_WORK_REMINDER_ALERT', {
          date: summary.today_ist,
          loggedSeconds: summary.today_logged_seconds,
          remainingSeconds: summary.today_remaining_seconds
        });

        await createNotification(
          cand.id,
          `Daily 2h Work Quota Reminder (${summary.today_ist})`,
          `You have logged ${loggedHrs}h / 2.00h today. Clock in and complete ${remHrs}h before 11:59 PM IST to avoid a 3-point scorecard deduction.`,
          'warning'
        );
      }
    }
  } catch (err) {
    console.error('[ERROR] [Evaluation::DailyQuotaCheck]', err.message);
  }
}

module.exports = {
  DAILY_QUOTA_SECONDS,
  POINTS_PER_MISSED_DAY,
  MAX_TOTAL_ATTENDANCE_DEDUCTION,
  computeGradeFromScore,
  toIstDateStr,
  getCandidateDailyWorkSummary,
  recalculateTaskEvaluationRollup,
  checkAndAlertDailyShortfalls
};
