import { AdministratorPrincipal } from "../security";
import {
  escapeAttribute,
  escapeHtml,
  errorDescription,
  fieldError,
  formatLifecycle,
  formatTimestamp,
  renderAdminPage,
  renderErrorSummary
} from "../web/admin-web.html";
import {
  ADMIN_WEB_ROOT,
  AdminWebPageError
} from "../web/admin-web.types";
import {
  ScorekeeperDisableImpact,
  ScorekeeperManagementSnapshot,
  ScorekeeperRosterEntry,
  ScorekeeperTournamentOption
} from "./scorekeeper-management.types";

export interface ScorekeeperManagementPageInput {
  principal: AdministratorPrincipal;
  csrfToken: string;
  snapshot: ScorekeeperManagementSnapshot;
  notice?: string;
  error?: AdminWebPageError;
  inviteValues?: { loginName?: string; displayName?: string };
}

export function renderScorekeeperManagementPage(
  input: ScorekeeperManagementPageInput
): string {
  const details = input.error?.details ?? [];
  return renderAdminPage({
    title: "Scorekeepers",
    principal: input.principal,
    csrfToken: input.csrfToken,
    content: `<section class="panel stack">
      <div><p class="eyebrow">Live scoring access</p>
        <h1>Scorekeepers</h1>
        <p>Provision separate scoring accounts and grant only the tournament or match access each scorer needs.</p></div>
      ${input.notice === undefined
        ? ""
        : `<p class="notice" role="status">${escapeHtml(input.notice)}</p>`}
      ${input.error === undefined
        ? ""
        : `<p class="error-message" role="alert">${escapeHtml(input.error.message)}</p>${renderErrorSummary(details)}`}
      ${renderInvitationForm(input, details)}
      ${renderInvitations(input.snapshot)}
    </section>
    ${renderLiveScorecardHandoffs(input.snapshot, input.csrfToken)}
    <div class="stack">${input.snapshot.scorekeepers.length === 0
      ? `<section class="panel"><h2>No scoring accounts</h2><p>Create an invitation to provision the first scorekeeper.</p></section>`
      : input.snapshot.scorekeepers.map((scorekeeper) =>
        renderScorekeeperCard(
          scorekeeper,
          input.snapshot.tournaments,
          input.csrfToken
        )
      ).join("")}</div>`
  });
}

function renderLiveScorecardHandoffs(snapshot: ScorekeeperManagementSnapshot, csrfToken: string): string {
  const rows = snapshot.tournaments.flatMap((tournament) => tournament.matches.flatMap((match) => {
    const scorecard = match.liveScorecard;
    if (scorecard === undefined) return [];
    return [`<details><summary>${escapeHtml(tournament.name)} · ${escapeHtml(match.label)}</summary>
      <form method="post" action="${ADMIN_WEB_ROOT}/scorekeepers/live-scorecards/${escapeAttribute(scorecard.sessionId)}/handoff">
        <input type="hidden" name="_csrf" value="${escapeAttribute(csrfToken)}">
        <input type="hidden" name="expectedVersion" value="${scorecard.version}">
        <label>Reason for handoff<input type="text" name="reason" maxlength="240" required></label>
        <label><input type="checkbox" name="confirm" value="yes" required> Close this native scorecard and continue in Excel</label>
        <button type="submit">Hand off to Excel</button>
      </form></details>`];
  }));
  return rows.length === 0 ? "" : `<section class="panel stack"><h2>Live scorecards</h2>${rows.join("")}</section>`;
}

export function renderScorekeeperTokenPage(input: {
  principal: AdministratorPrincipal;
  csrfToken: string;
  kind: "invitation" | "recovery";
  rawToken: string;
  expiresAt: string;
  displayName: string;
}): string {
  const label = input.kind === "invitation" ? "activation" : "recovery";
  return renderAdminPage({
    title: `Scorekeeper ${label} token`,
    principal: input.principal,
    csrfToken: input.csrfToken,
    content: `<p><a href="${ADMIN_WEB_ROOT}/scorekeepers">← Scorekeepers</a></p>
    <section class="panel narrow stack">
      <p class="eyebrow">Shown once</p>
      <h1>${escapeHtml(input.displayName)} ${escapeHtml(label)} token</h1>
      <p class="notice"><strong>Copy this token now.</strong> It is not stored in recoverable form and cannot be shown again. Share it through an approved private channel.</p>
      <div class="field"><span class="meta">One-time ${escapeHtml(label)} token</span>
        <p><code>${escapeHtml(input.rawToken)}</code></p></div>
      <p>Expires ${formatTimestamp(input.expiresAt)}.</p>
      <p><a class="button" href="${ADMIN_WEB_ROOT}/scorekeepers">I have copied the token</a></p>
    </section>`
  });
}

export function renderScorekeeperDisablePage(input: {
  principal: AdministratorPrincipal;
  csrfToken: string;
  impact: ScorekeeperDisableImpact;
  error?: AdminWebPageError;
}): string {
  const scorekeeper = input.impact.scorekeeper;
  const details = input.error?.details ?? [];
  const effective = scorekeeper.assignments.filter((assignment) => assignment.effective);
  return renderAdminPage({
    title: `Disable ${scorekeeper.displayName}`,
    principal: input.principal,
    csrfToken: input.csrfToken,
    content: `<p><a href="${ADMIN_WEB_ROOT}/scorekeepers">← Scorekeepers</a></p>
    <section class="panel narrow stack">
      <p class="eyebrow">Destructive access change</p>
      <h1>Disable ${escapeHtml(scorekeeper.displayName)}</h1>
      ${input.error === undefined
        ? ""
        : `<p class="error-message" role="alert">${escapeHtml(input.error.message)}</p>${renderErrorSummary(details)}`}
      <p>Disabling <strong>${escapeHtml(scorekeeper.loginName)}</strong> revokes all of its scoring sessions immediately. Grants remain recorded but cannot authorize commands while the account is disabled.</p>
      <dl>
        <dt>Active sessions</dt><dd>${scorekeeper.activeSessionCount}</dd>
        <dt>Effective assignments</dt><dd>${effective.length}</dd>
        <dt>Active live writer leases</dt><dd>${scorekeeper.writerImpact.length}</dd>
      </dl>
      ${renderAssignmentImpact(scorekeeper)}
      ${renderWriterImpact(scorekeeper)}
      <p class="notice">An affected live match keeps its canonical scoring stream. The disabled scorer becomes ineligible; another assigned scorer can recover ownership through the normal claim flow.</p>
      <form method="post" action="${ADMIN_WEB_ROOT}/scorekeepers/${escapeAttribute(scorekeeper.id)}/disable">
        <input type="hidden" name="_csrf" value="${escapeAttribute(input.csrfToken)}">
        <input type="hidden" name="confirmationDigest" value="${escapeAttribute(input.impact.confirmationDigest)}">
        <div class="field"><label for="field-confirmation">Enter <code>DISABLE ${escapeHtml(scorekeeper.loginName)}</code> to confirm</label>
          <input id="field-confirmation" name="confirmation" type="text" autocomplete="off" required${errorDescription(details, "confirmation")}>
          ${fieldError(details, "confirmation")}</div>
        <button type="submit">Disable scoring account</button>
      </form>
    </section>`
  });
}

function renderInvitationForm(
  input: ScorekeeperManagementPageInput,
  details: AdminWebPageError["details"]
): string {
  return `<section aria-labelledby="invite-heading"><h2 id="invite-heading">Invite a scorekeeper</h2>
    <p>The one-time activation token appears only on the next page.</p>
    <form method="post" action="${ADMIN_WEB_ROOT}/scorekeepers/invitations">
      <input type="hidden" name="_csrf" value="${escapeAttribute(input.csrfToken)}">
      <div class="grid">
        <div class="field"><label for="field-loginName">Login name</label>
          <input id="field-loginName" name="loginName" type="text" minlength="3" maxlength="64" autocomplete="off" value="${escapeAttribute(input.inviteValues?.loginName ?? "")}" required${errorDescription(details, "loginName")}>
          ${fieldError(details, "loginName")}</div>
        <div class="field"><label for="field-displayName">Display name</label>
          <input id="field-displayName" name="displayName" type="text" maxlength="80" value="${escapeAttribute(input.inviteValues?.displayName ?? "")}" required${errorDescription(details, "displayName")}>
          ${fieldError(details, "displayName")}</div>
      </div>
      <button type="submit">Create invitation</button>
    </form></section>`;
}

function renderInvitations(snapshot: ScorekeeperManagementSnapshot): string {
  if (snapshot.invitations.length === 0) {
    return `<section><h2>Invitations</h2><p>No pending or expired invitations.</p></section>`;
  }
  return `<section><h2>Invitations</h2><div class="table-scroll"><table>
    <thead><tr><th>Person</th><th>Login</th><th>State</th><th>Expires</th></tr></thead>
    <tbody>${snapshot.invitations.map((invitation) => `<tr>
      <td>${escapeHtml(invitation.displayName)}</td>
      <td>${escapeHtml(invitation.loginName)}</td>
      <td><span class="status">${escapeHtml(invitation.state)}</span></td>
      <td>${formatTimestamp(invitation.expiresAt)}</td>
    </tr>`).join("")}</tbody></table></div></section>`;
}

function renderScorekeeperCard(
  scorekeeper: ScorekeeperRosterEntry,
  tournaments: readonly ScorekeeperTournamentOption[],
  csrfToken: string
): string {
  const root = `${ADMIN_WEB_ROOT}/scorekeepers/${escapeAttribute(scorekeeper.id)}`;
  const active = scorekeeper.state === "active";
  return `<section class="panel stack" id="scorekeeper-${escapeAttribute(scorekeeper.id)}">
    <div><p class="eyebrow"><span class="status">${escapeHtml(scorekeeper.state)}</span></p>
      <h2>${escapeHtml(scorekeeper.displayName)}</h2>
      <p><strong>${escapeHtml(scorekeeper.loginName)}</strong> · ${scorekeeper.activeSessionCount} active session${scorekeeper.activeSessionCount === 1 ? "" : "s"} · last sign-in ${scorekeeper.lastAuthenticatedAt === undefined ? "never" : formatTimestamp(scorekeeper.lastAuthenticatedAt)}</p></div>
    ${renderAssignmentImpact(scorekeeper, csrfToken)}
    ${renderWriterImpact(scorekeeper)}
    ${active ? `<div class="grid">
      ${renderRecoveryForm(root, csrfToken)}
      ${renderGrantForm(root, csrfToken, tournaments)}
    </div>
    <p><a class="button secondary" href="${root}/disable">Review and disable account</a></p>`
    : `<p class="notice">This account cannot sign in or submit scoring commands.</p>`}
  </section>`;
}

function renderAssignmentImpact(
  scorekeeper: ScorekeeperRosterEntry,
  csrfToken?: string
): string {
  if (scorekeeper.assignments.length === 0) {
    return `<section><h3>Assignments</h3><p>No unrevoked assignments.</p></section>`;
  }
  return `<section><h3>Assignments</h3><div class="table-scroll"><table>
    <thead><tr><th>Scope</th><th>Expires</th><th>State</th><th>Action</th></tr></thead>
    <tbody>${scorekeeper.assignments.map((assignment) => `<tr>
      <td>${escapeHtml(assignment.tournamentName)} · ${escapeHtml(
        assignment.scopeKind === "tournament"
          ? "all eligible matches"
          : assignment.matchLabel ?? assignment.matchId ?? "match"
      )}</td>
      <td>${assignment.expiresAt === undefined ? "No expiry" : formatTimestamp(assignment.expiresAt)}</td>
      <td><span class="status">${assignment.effective
        ? "effective"
        : scorekeeper.state === "disabled"
          ? "inactive — account disabled"
          : "expired"}</span></td>
      <td>${scorekeeper.state === "active" && assignment.effective &&
          csrfToken !== undefined
        ? `<form method="post" action="${ADMIN_WEB_ROOT}/scorekeepers/${escapeAttribute(scorekeeper.id)}/assignments/${escapeAttribute(assignment.id)}/revoke">
            <input type="hidden" name="_csrf" value="${escapeAttribute(csrfToken)}">
            <label for="reason-${escapeAttribute(assignment.id)}">Reason</label>
            <input id="reason-${escapeAttribute(assignment.id)}" name="reason" type="text" maxlength="200" required>
            <button type="submit">Revoke</button>
          </form>`
        : "—"}</td>
    </tr>`).join("")}</tbody></table></div></section>`;
}

function renderWriterImpact(scorekeeper: ScorekeeperRosterEntry): string {
  if (scorekeeper.writerImpact.length === 0) {
    return `<section><h3>Current live writer impact</h3><p>No active live writer lease.</p></section>`;
  }
  return `<section class="notice"><h3>Current live writer impact</h3>
    <ul>${scorekeeper.writerImpact.map((impact) => `<li>${escapeHtml(impact.tournamentName)} · ${escapeHtml(impact.matchLabel)} · lease expires ${formatTimestamp(impact.expiresAt)}</li>`).join("")}</ul>
  </section>`;
}

function renderRecoveryForm(root: string, csrfToken: string): string {
  return `<section><h3>Issue recovery</h3><p>Invalidate any prior unused recovery token and show a new one once.</p>
    <form method="post" action="${root}/recovery">
      <input type="hidden" name="_csrf" value="${escapeAttribute(csrfToken)}">
      <button type="submit">Create recovery token</button>
    </form></section>`;
}

function renderGrantForm(
  root: string,
  csrfToken: string,
  tournaments: readonly ScorekeeperTournamentOption[]
): string {
  if (tournaments.length === 0) {
    return `<section><h3>Grant assignment</h3><p>No published tournament has an assignable match.</p></section>`;
  }
  return `<section><h3>Grant assignment</h3>
    <form method="post" action="${root}/assignments">
      <input type="hidden" name="_csrf" value="${escapeAttribute(csrfToken)}">
      <div class="field"><label for="scope-${escapeAttribute(root)}">Scope</label>
        <select id="scope-${escapeAttribute(root)}" name="scopeKind" required>
          <option value="tournament">Entire tournament</option>
          <option value="match">One match</option>
        </select></div>
      <div class="field"><label for="tournament-${escapeAttribute(root)}">Tournament</label>
        <select id="tournament-${escapeAttribute(root)}" name="tournamentId" required>
          ${tournaments.map((tournament) => `<option value="${escapeAttribute(tournament.id)}">${escapeHtml(tournament.name)} · ${escapeHtml(formatLifecycle(tournament.lifecycle))}</option>`).join("")}
        </select></div>
      <div class="field"><label for="match-${escapeAttribute(root)}">Match (required only for one-match scope)</label>
        <select id="match-${escapeAttribute(root)}" name="matchId">
          <option value="">No match — tournament-wide</option>
          ${tournaments.flatMap((tournament) => tournament.matches.map((match) =>
            `<option value="${escapeAttribute(match.id)}">${escapeHtml(tournament.name)} · ${escapeHtml(match.label)} · ${escapeHtml(match.status)}</option>`
          )).join("")}
        </select></div>
      <div class="field"><label for="expires-${escapeAttribute(root)}">Optional expiry (ISO 8601)</label>
        <input id="expires-${escapeAttribute(root)}" name="expiresAt" type="text" placeholder="2030-01-01T17:00:00Z"></div>
      <button type="submit">Grant assignment</button>
    </form></section>`;
}
