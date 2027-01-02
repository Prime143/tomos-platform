/**
 * TOMOS Corporation — Permanent GitHub Push & Fork Commit Tracker
 *
 * Tracks ALL commits/pushes across every active candidate's GitHub fork,
 * open/merged PR branches, and upstream repositories (`tomos-swarm-sec` and
 * `tomos-platform`), persisting them permanently in `candidate_pushes`.
 *
 * Quota-safe design:
 *  - Uses `If-None-Match` (ETag) conditional requests on GitHub REST endpoints
 *    so unchanged responses return HTTP 304 and consume 0 rate-limit points.
 *  - Uses GitHub public commit Atom feeds (`/<owner>/<repo>/commits/<branch>.atom`)
 *    for fork branch polling without consuming GitHub REST API quota.
 */

const { all, get, run, logAudit, ready } = require('../database');

const SYNC_COOLDOWN_MS = 90 * 1000;
const FETCH_TIMEOUT_MS = 7000;
const MIN_PUSH_SYNC_MS = Date.parse('2026-12-31T00:00:00Z');

const etagCache = new Map();
const discoveredForkCache = new Map(); // lowerHandle -> Set<repoFullName>
const discoveredBranchCache = new Map(); // repoFullName -> Set<branchName>

let lastSyncAttemptAt = 0;
let inFlightSync = null;

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)));
}

function normalizeCommitSha(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'head' || s === 'deleted' || s.startsWith('iss-')) return null;
  if (!/^[a-f0-9]{7,40}$/.test(s)) return null;
  return s.slice(0, 7);
}

function normalizeSqliteTimestamp(dateInput) {
  if (!dateInput) {
    return new Date().toISOString().slice(0, 19).replace('T', ' ');
  }
  const raw = String(dateInput).trim();
  const iso = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return new Date().toISOString().slice(0, 19).replace('T', ' ');
  }
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

function buildGithubHeaders(accept = 'application/vnd.github+json', etag = null) {
  const headers = {
    'Accept': accept,
    'User-Agent': 'TOMOS-Governance-Platform/1.0 (+https://tomoscorp.in)'
  };
  if (process.env.GITHUB_TOKEN) {
    headers['Authorization'] = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  if (etag) {
    headers['If-None-Match'] = etag;
  }
  return headers;
}

async function fetchWithEtag(url, fetchImpl = fetch, accept = 'application/vnd.github+json') {
  const cached = etagCache.get(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      headers: buildGithubHeaders(accept, cached?.etag || null),
      signal: controller.signal
    });
    if (res.status === 304 && cached) {
      return { ok: true, status: 304, data: cached.data };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    const text = await res.text();
    const data = accept.includes('json') ? JSON.parse(text) : text;
    const newEtag = res.headers.get('etag');
    if (newEtag) {
      etagCache.set(url, { etag: newEtag, data });
    }
    return { ok: true, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, error: err.message, data: null };
  } finally {
    clearTimeout(timer);
  }
}

function parseCommitAtomFeed(xmlText, { repoFullName, branch = 'main' } = {}) {
  if (!xmlText || typeof xmlText !== 'string') return [];
  const entries = [];
  const entryBlocks = xmlText.match(/<entry>[\s\S]*?<\/entry>/g) || [];

  for (const block of entryBlocks) {
    const idMatch = block.match(/Grit::Commit\/([a-fA-F0-9]{7,40})/);
    const linkMatch = block.match(/<link[^>]*href="([^"]+)"/);
    const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/);
    const updatedMatch = block.match(/<updated>([^<]+)<\/updated>/);
    const authorNameMatch = block.match(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>/);
    const authorUriMatch = block.match(/<author>[\s\S]*?<uri>https:\/\/github\.com\/([^<\s/]+)<\/uri>/);

    const sha = normalizeCommitSha(idMatch ? idMatch[1] : null);
    if (!sha) continue;

    const updatedIso = updatedMatch ? updatedMatch[1].trim() : '';
    const pubMs = Date.parse(updatedIso);
    if (Number.isFinite(pubMs) && pubMs < MIN_PUSH_SYNC_MS) continue;

    const message = decodeXmlEntities(titleMatch ? titleMatch[1] : 'Git commit')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);

    entries.push({
      repo_full_name: repoFullName,
      branch,
      commit_sha: sha,
      commit_message: message || 'Git commit',
      commit_url: linkMatch ? linkMatch[1] : `https://github.com/${repoFullName}/commit/${sha}`,
      author_name: decodeXmlEntities(authorNameMatch ? authorNameMatch[1] : '').trim(),
      author_handle: decodeXmlEntities(authorUriMatch ? authorUriMatch[1] : '').trim(),
      pushed_at: normalizeSqliteTimestamp(updatedIso)
    });
  }

  return entries;
}

async function resolveActorByHandle(rawHandle, candidatesList = null) {
  const handle = String(rawHandle || '').replace(/^@/, '').trim();
  if (!handle) {
    return { candidate_id: null, actor_name: 'External Contributor', github_username: '' };
  }
  const lower = handle.toLowerCase();
  if (lower === 'prime143' || lower === 'vijay' || lower.includes('ukande')) {
    return {
      candidate_id: null,
      actor_name: 'Vijay Bhagwat Ukande (@Prime143)',
      github_username: 'Prime143'
    };
  }
  const list = candidatesList || await all('SELECT id, name, github_username FROM candidates');
  const match = list.find(c => String(c.github_username || '').trim().toLowerCase() === lower);
  if (match) {
    return {
      candidate_id: match.id,
      actor_name: match.name,
      github_username: match.github_username || handle
    };
  }
  return {
    candidate_id: null,
    actor_name: `@${handle}`,
    github_username: handle
  };
}

async function recordCandidatePush({
  candidateId = null,
  actorName = '',
  githubUsername = '',
  repoFullName = 'Prime143/tomos-swarm-sec',
  branch = 'main',
  commitSha,
  commitMessage = '',
  commitUrl = '',
  sourceType = 'webhook',
  filesChanged = '',
  pushedAt = null,
  skipAudit = false
} = {}) {
  const sha = normalizeCommitSha(commitSha);
  if (!sha) return { inserted: false, skipped: true };

  await ready();

  let resolvedCandId = candidateId || null;
  let resolvedActor = String(actorName || '').trim();
  let resolvedHandle = String(githubUsername || '').replace(/^@/, '').trim();

  if (!resolvedCandId && resolvedHandle) {
    const actor = await resolveActorByHandle(resolvedHandle);
    resolvedCandId = actor.candidate_id;
    if (!resolvedActor) resolvedActor = actor.actor_name;
    resolvedHandle = actor.github_username;
  }
  if (!resolvedActor) {
    resolvedActor = resolvedHandle ? `@${resolvedHandle}` : 'External Contributor';
  }

  const normRepo = String(repoFullName || 'Prime143/tomos-swarm-sec').trim().slice(0, 140);
  const normBranch = String(branch || 'main').replace(/^refs\/heads\//, '').trim().slice(0, 100) || 'main';
  const normMsg = String(commitMessage || 'Git push').split(/\r?\n/)[0].trim().slice(0, 180);
  const normUrl = (commitUrl && /^https:\/\/github\.com\//i.test(String(commitUrl)))
    ? String(commitUrl).trim().slice(0, 255)
    : `https://github.com/${normRepo}/commit/${sha}`;
  const normFiles = String(filesChanged || '').trim().slice(0, 200);
  const normTs = normalizeSqliteTimestamp(pushedAt);

  const existing = await get(
    'SELECT id FROM candidate_pushes WHERE repo_full_name = ? AND branch = ? AND commit_sha = ? LIMIT 1',
    [normRepo, normBranch, sha]
  );

  if (existing) {
    await run(
      `UPDATE candidate_pushes
       SET candidate_id = COALESCE(candidate_id, ?),
           github_username = COALESCE(NULLIF(github_username, ''), ?),
           commit_message = COALESCE(NULLIF(commit_message, ''), ?),
           commit_url = COALESCE(NULLIF(commit_url, ''), ?),
           files_changed = COALESCE(NULLIF(files_changed, ''), ?)
       WHERE id = ?`,
      [resolvedCandId, resolvedHandle || null, normMsg, normUrl, normFiles, existing.id]
    );
    return { inserted: false, existingId: existing.id };
  }

  const ins = await run(
    `INSERT INTO candidate_pushes
     (candidate_id, actor_name, github_username, repo_full_name, branch, commit_sha, commit_message, commit_url, source_type, files_changed, pushed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      resolvedCandId,
      resolvedActor,
      resolvedHandle || null,
      normRepo,
      normBranch,
      sha,
      normMsg,
      normUrl,
      sourceType || 'webhook',
      normFiles,
      normTs
    ]
  );

  if (!skipAudit) {
    await logAudit(resolvedCandId, sourceType === 'fork_sync' ? 'GITHUB_FORK_PUSH_SYNCED' : 'GITHUB_PUSH_PERMANENT_RECORDED', {
      repo: normRepo,
      branch: normBranch,
      commitSha: sha,
      actor: resolvedActor,
      githubUsername: resolvedHandle || null,
      sourceType,
      message: normMsg,
      url: normUrl,
      pushedAt: normTs
    });
  }

  return { inserted: true, id: ins.lastID, sha };
}

async function backfillPushesFromTelemetry(candidatesList) {
  const rows = await all(
    `SELECT * FROM pipeline_telemetry
     WHERE commit_sha IS NOT NULL
       AND commit_sha != 'HEAD'
       AND commit_sha != 'DELETED'
       AND commit_sha NOT LIKE 'ISS-%'
     ORDER BY id ASC`
  );

  let added = 0;
  for (const r of rows) {
    const title = String(r.pr_title || '');
    if (/CodeQL/i.test(title) && !r.pr_number) continue;

    let repoFullName = 'Prime143/tomos-swarm-sec';
    if (title.includes('[tomos-platform]') || String(r.target_path || '').startsWith('tomos-platform') || String(r.pr_url || '').includes('/tomos-platform')) {
      repoFullName = 'Prime143/tomos-platform';
    } else if (r.candidate_id && r.pr_number) {
      const cand = candidatesList.find(c => c.id === r.candidate_id);
      if (cand && cand.github_username && r.is_merged === 0) {
        const knownSet = discoveredForkCache.get(cand.github_username.toLowerCase());
        const firstFork = knownSet ? Array.from(knownSet)[0] : null;
        if (firstFork) repoFullName = firstFork;
      }
    }

    const cand = r.candidate_id ? candidatesList.find(c => c.id === r.candidate_id) : null;
    const ghUser = cand?.github_username || (String(r.candidate_name || '').includes('@Prime143') ? 'Prime143' : '');

    const res = await recordCandidatePush({
      candidateId: r.candidate_id || null,
      actorName: r.candidate_name || 'External Contributor',
      githubUsername: ghUser,
      repoFullName,
      branch: r.branch || 'main',
      commitSha: r.commit_sha,
      commitMessage: title.replace(/^\[(tomos-swarm-sec|tomos-platform)\]\s*/i, ''),
      commitUrl: r.pr_url || `https://github.com/${repoFullName}/commit/${r.commit_sha}`,
      sourceType: r.pr_number ? 'pr_sync' : 'webhook',
      filesChanged: r.target_path || '',
      pushedAt: r.updated_at,
      skipAudit: true
    });
    if (res.inserted) added++;
  }
  return added;
}

function addTargetRepoBranch(map, repoFullName, branch, ownerHint = null) {
  if (!repoFullName || !branch) return;
  const key = `${repoFullName}::${branch}`;
  if (!map.has(key)) {
    map.set(key, { repoFullName, branch, ownerHint });
  }
}

async function syncAllCandidatePushes({ force = false, fetchFn } = {}) {
  const now = Date.now();
  if (!force && (now - lastSyncAttemptAt) < SYNC_COOLDOWN_MS) {
    return { skipped: true, reason: 'cooldown' };
  }
  if (inFlightSync) return inFlightSync;

  const doFetch = fetchFn || fetch;
  lastSyncAttemptAt = now;

  inFlightSync = (async () => {
    await ready();
    const candidates = await all('SELECT id, name, github_username FROM candidates ORDER BY id ASC');
    const backfilled = await backfillPushesFromTelemetry(candidates);

    const trackedHandles = new Map();
    for (const c of candidates) {
      const h = String(c.github_username || '').replace(/^@/, '').trim();
      if (h && h !== 'PENDING_GITHUB_HANDLE') {
        trackedHandles.set(h.toLowerCase(), { candidate: c, handle: h });
      }
    }

    const targets = new Map();
    addTargetRepoBranch(targets, 'Prime143/tomos-swarm-sec', 'main', 'Prime143');
    addTargetRepoBranch(targets, 'Prime143/tomos-platform', 'main', 'Prime143');

    // Seed targets from already persisted push & pipeline history so Atom polling works even under REST rate limits
    const priorRows = await all('SELECT DISTINCT repo_full_name, branch, github_username FROM candidate_pushes');
    for (const row of priorRows) {
      addTargetRepoBranch(targets, row.repo_full_name, row.branch || 'main', row.github_username || null);
    }

    // 1. Discover active forks of Prime143/tomos-swarm-sec (ETag-cached -> 0 quota on 304)
    const forksRes = await fetchWithEtag('https://api.github.com/repos/Prime143/tomos-swarm-sec/forks?per_page=100', doFetch);
    if (forksRes.ok && Array.isArray(forksRes.data)) {
      for (const fork of forksRes.data) {
        const owner = String(fork.owner?.login || '').trim();
        const lowerOwner = owner.toLowerCase();
        if (!owner || !fork.full_name) continue;
        if (!discoveredForkCache.has(lowerOwner)) discoveredForkCache.set(lowerOwner, new Set());
        discoveredForkCache.get(lowerOwner).add(fork.full_name);
        if (trackedHandles.has(lowerOwner)) {
          addTargetRepoBranch(targets, fork.full_name, fork.default_branch || 'main', owner);
        }
      }
    }

    // 2. Discover candidate fork pushes directly via public user events + fork branches (ETag-cached)
    let insertedCount = backfilled;
    const handlesToCheck = [...Array.from(trackedHandles.values()).map(v => v.handle), 'Prime143'];

    for (const handle of handlesToCheck) {
      const lower = handle.toLowerCase();
      const candMeta = trackedHandles.get(lower)?.candidate || null;
      const actor = await resolveActorByHandle(handle, candidates);

      const evRes = await fetchWithEtag(`https://api.github.com/users/${encodeURIComponent(handle)}/events/public?per_page=30`, doFetch);
      if (evRes.ok && Array.isArray(evRes.data)) {
        for (const ev of evRes.data) {
          if (ev.type !== 'PushEvent') continue;
          const repoName = String(ev.repo?.name || '').trim();
          const branch = String(ev.payload?.ref || 'main').replace(/^refs\/heads\//, '');
          if (!repoName) continue;
          if (!/tomos|swarm-sec/i.test(repoName)) continue;

          addTargetRepoBranch(targets, repoName, branch, candMeta ? handle : null);
          const commits = Array.isArray(ev.payload?.commits) ? ev.payload.commits : [];
          if (commits.length === 0 && ev.payload?.head) {
            commits.push({ sha: ev.payload.head, message: `Git push to ${branch}` });
          }
          for (const cm of commits) {
            const res = await recordCandidatePush({
              candidateId: actor.candidate_id,
              actorName: actor.actor_name,
              githubUsername: actor.github_username,
              repoFullName: repoName,
              branch,
              commitSha: cm.sha,
              commitMessage: cm.message || `Git push to ${branch}`,
              commitUrl: `https://github.com/${repoName}/commit/${cm.sha}`,
              sourceType: repoName.startsWith('Prime143/') ? 'webhook' : 'fork_sync',
              pushedAt: ev.created_at
            });
            if (res.inserted) insertedCount++;
          }
        }
      }

      if (candMeta) {
        const knownRepos = discoveredForkCache.get(lower)
          ? Array.from(discoveredForkCache.get(lower))
          : [`${handle}/tomos-swarm-sec`, `${handle}/cyberforge-swarm-sec`];

        for (const forkRepo of knownRepos) {
          addTargetRepoBranch(targets, forkRepo, 'main', handle);
          const brRes = await fetchWithEtag(`https://api.github.com/repos/${forkRepo}/branches?per_page=30`, doFetch);
          if (brRes.ok && Array.isArray(brRes.data)) {
            if (!discoveredBranchCache.has(forkRepo)) discoveredBranchCache.set(forkRepo, new Set());
            for (const br of brRes.data) {
              if (!br.name) continue;
              discoveredBranchCache.get(forkRepo).add(br.name);
              addTargetRepoBranch(targets, forkRepo, br.name, handle);
            }
          } else if (discoveredBranchCache.has(forkRepo)) {
            for (const brName of discoveredBranchCache.get(forkRepo)) {
              addTargetRepoBranch(targets, forkRepo, brName, handle);
            }
          }
        }
      }
    }

    // 3. Poll quota-free Atom commit feeds for every discovered repo/branch target
    for (const target of targets.values()) {
      const safeBranchPath = target.branch.split('/').map(encodeURIComponent).join('/');
      const atomUrl = `https://github.com/${target.repoFullName}/commits/${safeBranchPath}.atom`;
      const atomRes = await fetchWithEtag(atomUrl, doFetch, 'application/atom+xml,application/xml,text/xml');
      if (!atomRes.ok || typeof atomRes.data !== 'string') continue;

      const entries = parseCommitAtomFeed(atomRes.data, {
        repoFullName: target.repoFullName,
        branch: target.branch
      });

      const isUpstream = target.repoFullName.startsWith('Prime143/');
      const ownerLower = target.ownerHint ? target.ownerHint.toLowerCase() : null;

      for (const entry of entries) {
        const handleCandidate = entry.author_handle || entry.author_name;
        let actor = await resolveActorByHandle(handleCandidate, candidates);

        // Fallback attribution on a candidate's own fork when local git config email is unlinked
        if (!actor.candidate_id && !isUpstream && ownerLower) {
          const authorLower = String(handleCandidate || '').toLowerCase();
          if (authorLower !== 'prime143' && !trackedHandles.has(authorLower)) {
            actor = await resolveActorByHandle(target.ownerHint, candidates);
          }
        }

        // Skip upstream Lead commits mirrored in a candidate fork's main/feature history
        if (!isUpstream && ownerLower && actor.github_username.toLowerCase() !== ownerLower) {
          continue;
        }
        // On upstream repos, skip completely unattributed bots/unknowns unless handle resolved
        if (isUpstream && !actor.candidate_id && actor.github_username !== 'Prime143') {
          continue;
        }

        const res = await recordCandidatePush({
          candidateId: actor.candidate_id,
          actorName: actor.actor_name,
          githubUsername: actor.github_username,
          repoFullName: entry.repo_full_name,
          branch: entry.branch,
          commitSha: entry.commit_sha,
          commitMessage: entry.commit_message,
          commitUrl: entry.commit_url,
          sourceType: isUpstream ? 'webhook' : 'fork_sync',
          pushedAt: entry.pushed_at
        });
        if (res.inserted) insertedCount++;
      }
    }

    return {
      synced: true,
      inserted_new: insertedCount,
      targets_checked: targets.size,
      candidates_checked: trackedHandles.size
    };
  })().finally(() => {
    inFlightSync = null;
  });

  return inFlightSync;
}

module.exports = {
  recordCandidatePush,
  parseCommitAtomFeed,
  syncAllCandidatePushes,
  normalizeCommitSha
};
