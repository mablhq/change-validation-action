// The pull request comment: after the stage request, keeps the pull request's comment on mabl's change
// validation report, posting the markdown mabl renders. It never fails the run. The README says when
// it posts.

import {readFileSync} from 'node:fs';

import {escapeInvisible} from './lib/policy-read.mjs';
import {USER_AGENT, apiUrlOf, mablHeaders} from './lib/mabl-api.mjs';
import {COMMIT_SHA, MAX_ANNOTATION_CHARS, MINUTE_MS, TAKEN, TITLE, isObject, redactor, repositoryIdOf} from './lib/shared.mjs';
import {annotation, shorten} from './lib/workflow-commands.mjs';

export const REPORT_PATH = '/changeValidation/report';
// The first line of every comment mabl renders, and how its second line opens.
export const MARKER = '<!-- mabl-change-validation -->';
const DATA_PREFIX = '<!-- mabl-change-validation-data ';
const DATA_SUFFIX = ' -->';
// The dispatch states that say a waived check's analysis is in; its status doesn't.
const FINISHED_DISPATCH_STATES = new Set(['dispatched', 'nothing_to_run', 'dry_run', 'refused']);
export const POLL_INTERVAL_MS = 20_000;
const NO_CHANGE_AGENT = 'no_change_agent';
const DEFAULT_WAIT_MINUTES = 15;
const REQUEST_TIMEOUT_MS = 30_000;
const COMMENTS_PER_PAGE = 100;
const MAX_COMMENT_PAGES = 30;

const firstLine = (text) => String(text).split(/\r?\n/, 1)[0];
const sameBody = (a, b) => String(a).replace(/\r\n/g, '\n').trimEnd() === String(b).replace(/\r\n/g, '\n').trimEnd();

const FIND_QUERY =
  'query($owner: String!, $name: String!, $number: Int!, $after: String) { viewer { login } repository(owner: $owner, name: $name) { pullRequest(number: $number) { id headRefOid comments(first: 100, after: $after) { nodes { id body author { __typename login } } pageInfo { hasNextPage endCursor } } } } }';
const CREATE_MUTATION = 'mutation($subject: ID!, $body: String!) { addComment(input: {subjectId: $subject, body: $body}) { commentEdge { node { id } } } }';
const UPDATE_MUTATION = 'mutation($id: ID!, $body: String!) { updateIssueComment(input: {id: $id, body: $body}) { issueComment { id } } }';

const sendsNothing = (env) => String(env.CHANGE_VALIDATION_SEND ?? '').trim() === 'false';

// `wait` on a pull request's own stage request mabl took, a comment's included, or on a pull request or
// comment event with send: 'false'; `merged` after a merged event mabl took; `once` after an awaited merge
// queue entry's status was published; otherwise null.
export function commentPlan({env, payload}) {
  if (String(env.CHANGE_VALIDATION_COMMENT ?? '').trim().toLowerCase() !== 'true' || !/^[1-9][0-9]*$/.test(String(env.PULL_REQUEST_NUMBER ?? ''))) {
    return null;
  }
  const eventName = env.GITHUB_EVENT_NAME;
  if (sendsNothing(env)) {
    return env.CHANGE_VALIDATION_OUTCOME === 'comment_only' && (eventName === 'pull_request' || eventName === 'issue_comment') ? 'wait' : null;
  }
  if (env.CHANGE_VALIDATION_AWAIT === 'true') {
    return eventName === 'merge_group' && String(env.CHANGE_VALIDATION_STATUS ?? '') !== '' ? 'once' : null;
  }
  if (!TAKEN.has(env.CHANGE_VALIDATION_OUTCOME)) {
    return null;
  }
  if (eventName === 'issue_comment') {
    return 'wait';
  }
  if (eventName !== 'pull_request') {
    return null;
  }
  return payload?.action === 'closed' ? 'merged' : 'wait';
}

// The mabl agent's session_id on a comment's data line, or null. A workspace has one agent per pull
// request, so it tells two callers' comments apart even when they share a token.
export function dataSession(text) {
  const line = String(text).split(/\r?\n/, 2)[1] ?? '';
  if (!line.startsWith(DATA_PREFIX) || !line.endsWith(DATA_SUFFIX)) {
    return null;
  }
  try {
    const session = JSON.parse(line.slice(DATA_PREFIX.length, -DATA_SUFFIX.length))?.session_id;
    return typeof session === 'string' && session !== '' ? session : null;
  } catch {
    return null;
  }
}

// Whether every application the change reaches, and mabl can analyse, has its analysis.
export function applicationsAnalyzed(report) {
  return report.applications
    .filter((application) => isObject(application) && application.applies === true && typeof application.mabl_application_id === 'string' && application.mabl_application_id !== '')
    .every((application) => isObject(application.analysis));
}

// The report's markdown, with a line after its heading when the report is for an older head than
// `pullRequestHead`. The trigger word is named only when it fits in a code span as typed.
export function commentBody(report, {pullRequestHead, triggerWord}) {
  const reportHead = String(report.pull_request_head_sha ?? '').toLowerCase();
  const currentHead = String(pullRequestHead ?? '').toLowerCase();
  if (!COMMIT_SHA.test(reportHead) || !COMMIT_SHA.test(currentHead) || reportHead === currentHead) {
    return report.markdown;
  }
  const word = String(triggerWord ?? '').trim();
  const nameable = word !== '' && !word.includes('`') && escapeInvisible(word) === word;
  const notice = `This report is for \`${reportHead.slice(0, 7)}\`; the pull request is now at \`${currentHead.slice(0, 7)}\`.${nameable ? ` Comment \`${word}\` to check the new head.` : ''}`;
  const lines = String(report.markdown).split('\n');
  // The report opens with the marker line and the data line, then a heading when it has one.
  const headingEnd = /^#/.test(lines[2] ?? '') ? 3 : 2;
  const rest = lines.slice(headingEnd);
  while (rest.length > 0 && rest[0].trim() === '') {
    rest.shift();
  }
  return [...lines.slice(0, headingEnd), '', notice, ...(rest.length > 0 ? ['', ...rest] : [])].join('\n');
}

// Whether a check mabl was asked for can still change without another request: it waits on the agent,
// as after a comment's request at a head it already analysed, or its tests are still running.
export function checksMoving(report) {
  const stages = Array.isArray(report.status?.stages) ? report.status.stages : [];
  return stages.some((stage) => Array.isArray(stage?.checks) && stage.checks.some((check) => check?.status === 'waiting' || check?.status === 'running'));
}

// The checks requested at the newest head mabl was asked about.
const requestedChecks = (report) =>
  (Array.isArray(report.status?.stages) ? report.status.stages : [])
    .filter((stage) => stage?.outdated !== true && Array.isArray(stage?.checks))
    .flatMap((stage) => stage.checks)
    .filter((check) => isObject(check) && check.status !== 'not_requested');

const awaitsWaivedAnalysis = (check) => check.kind === 'impacted' && check.status === 'waived' && !FINISHED_DISPATCH_STATES.has(check.dispatch?.state);

// Whether no analysis is still to come, other than for the checks `checksMoving` sees. With every requested stage
// outdated, a request for the new head may still be on its way.
export function analysesSettled(report) {
  const requested = requestedChecks(report);
  return requested.length === 0 ? applicationsAnalyzed(report) : !requested.some(awaitsWaivedAnalysis);
}

// Why a report can't be posted, or null.
function unreadableReason(report) {
  if (!isObject(report) || !Array.isArray(report.applications)) {
    return 'no applications list';
  }
  if (typeof report.markdown !== 'string' || firstLine(report.markdown) !== MARKER) {
    return `markdown that doesn't start with ${MARKER}`;
  }
  return dataSession(report.markdown) ? null : 'markdown with no data line naming its session';
}

class CommentFailure extends Error {
  constructor(message, {forbidden = false} = {}) {
    super(message);
    this.forbidden = forbidden;
  }
}

async function readReport({apiUrl, apiKey, request, fetchImpl}) {
  try {
    const response = await fetchImpl(`${apiUrl}${REPORT_PATH}`, {
      method: 'POST',
      headers: mablHeaders(apiKey),
      body: JSON.stringify(request),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const raw = await response.text();
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
    return {status: response.status, body};
  } catch (error) {
    return {status: 0, body: null, error: String(error?.message ?? error)};
  }
}

const describeAnswer = ({status, body, error}) =>
  `${status ? `HTTP ${status}` : 'no answer'}${typeof body?.error_code === 'string' ? ` ${body.error_code}` : ''}${(error ?? body?.message) ? `: ${error ?? body.message}` : ''}`;

// GitHub's GraphQL API with the step's token. A token that can't write answers 200 with a FORBIDDEN error.
function githubGraphql({env, fetchImpl}) {
  const githubApiUrl = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const graphqlUrl = env.GITHUB_GRAPHQL_URL || `${githubApiUrl}/graphql`;
  return async (query, variables) => {
    let response;
    try {
      response = await fetchImpl(graphqlUrl, {
        method: 'POST',
        headers: {Authorization: `Bearer ${String(env.GH_TOKEN ?? '').trim()}`, 'Content-Type': 'application/json', 'User-Agent': USER_AGENT},
        body: JSON.stringify({query, variables}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new CommentFailure(`no answer: ${error?.message ?? error}`);
    }
    if (!response.ok) {
      throw new CommentFailure(`HTTP ${response.status}`, {forbidden: response.status === 401 || response.status === 403});
    }
    const answer = await response.json().catch(() => null);
    const [error] = Array.isArray(answer?.errors) ? answer.errors : [];
    if (error) {
      throw new CommentFailure(`${error?.type ?? 'error'}: ${error?.message ?? ''}`, {forbidden: error?.type === 'FORBIDDEN'});
    }
    return answer?.data ?? {};
  };
}

// GraphQL names a bot author without the [bot] its viewer login has.
const authoredBy = (viewer) => (author) =>
  isObject(author) && typeof author.login === 'string' && (author.login === viewer || (author.__typename === 'Bot' && `${author.login}[bot]` === viewer));

// Pages through the pull request's comments until `matches` finds this token's own comment. Returns the pull
// request's node id, its head on GitHub, and that comment, or null.
async function findOwnComment({graphql, owner, name, number, matches}) {
  let after = null;
  let subject = null;
  let head = null;
  for (let page = 0; page < MAX_COMMENT_PAGES; page += 1) {
    const data = await graphql(FIND_QUERY, {owner, name, number, after});
    const viewer = data?.viewer?.login;
    const pull = data?.repository?.pullRequest;
    if (typeof viewer !== 'string' || viewer === '' || !pull) {
      throw new CommentFailure(`GitHub named no ${pull ? 'login for the token' : `pull request #${number}`}`);
    }
    subject = pull.id;
    head = pull.headRefOid;
    const own = authoredBy(viewer);
    const nodes = Array.isArray(pull.comments?.nodes) ? pull.comments.nodes : [];
    const found = nodes.find((node) => isObject(node) && own(node.author) && typeof node.body === 'string' && matches(node.body));
    if (found) {
      return {subject, head, comment: found};
    }
    if (pull.comments?.pageInfo?.hasNextPage !== true || nodes.length < COMMENTS_PER_PAGE) {
      break;
    }
    after = pull.comments.pageInfo.endCursor;
  }
  return {subject, head, comment: null};
}

// Creates or updates the oldest comment this token wrote on the pull request whose first line is the
// marker and whose data line names `report`'s session. With `reread`, the report is read again just
// before the write, and the newer one is written when it names the same session; if that read fails
// or names another session, it throws and writes nothing. `render(report, pullRequestHead)` turns a
// report and the pull request's head on GitHub into the comment's body. Returns what it did and the
// report the comment now shows.
async function upsertComment({env, number, report, fetchImpl, reread, render}) {
  const [owner, name] = String(env.GITHUB_REPOSITORY ?? '').split('/');
  const graphql = githubGraphql({env, fetchImpl});
  const session = dataSession(report.markdown);
  const {subject, head: currentHead, comment: oldest} = await findOwnComment({
    graphql,
    owner,
    name,
    number,
    matches: (body) => firstLine(body) === MARKER && dataSession(body) === session,
  });
  let latestReport = report;
  // Nothing is written when the comment already shows this report, so there is nothing to read again for.
  if (reread && !(oldest && sameBody(oldest.body, render(report, currentHead)))) {
    const rereadReport = await reread();
    // An older report must not replace what a sending run may have just written, so a read that
    // fails or names another session writes nothing and leaves the next poll to start again.
    if (!rereadReport) {
      throw new CommentFailure("mabl's report couldn't be read again before the write");
    }
    if (dataSession(rereadReport.markdown) !== session) {
      throw new CommentFailure("mabl's report moved to another session before the write");
    }
    latestReport = rereadReport;
  }
  const markdown = render(latestReport, currentHead);
  if (!oldest) {
    await graphql(CREATE_MUTATION, {subject, body: markdown});
    return {effect: 'created', latestReport};
  }
  if (sameBody(oldest.body, markdown)) {
    return {effect: 'unchanged', latestReport};
  }
  await graphql(UPDATE_MUTATION, {id: oldest.id, body: markdown});
  return {effect: 'updated', latestReport};
}

// The first line of the notice posted when a merged pull request's mabl branch wasn't merged into master.
export const UNMERGED_MARKER = '<!-- mabl-change-validation-unmerged -->';
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

// A name from mabl, safe inside a code span: one line, no backticks, so it can't mention anyone or add markdown.
const codeSpan = (text) => `\`${String(text ?? '').replace(/[`\r\n]/g, "'") || 'unnamed'}\``;

function unmergedLine(branch) {
  if (branch.outcome === 'failed') {
    return `- ${codeSpan(branch.name)}: the merge into master failed, and the branch may be partly merged. Check it and finish the merge by hand in mabl.`;
  }
  const named = Array.isArray(branch.entities) ? branch.entities.filter(isObject).map((entity) => `${/^[a-z_]+$/.test(entity.type) ? entity.type : 'entity'} ${codeSpan(entity.name)}`) : [];
  const more = Number.isInteger(branch.more) && branch.more > 0 ? ` and ${branch.more} more` : '';
  const movedPast = named.length > 0 ? ` for ${named.join(', ')}${more}` : '';
  return `- ${codeSpan(branch.name)}: master changed after the branch${movedPast}. Merge the branch into master by hand in mabl.`;
}

// The people to tell: the pull request's author and whoever merged it, without bots.
function mentionsOf(payload) {
  const people = [payload?.pull_request?.user, payload?.pull_request?.merged_by]
    .filter((user) => isObject(user) && user.type !== 'Bot' && typeof user.login === 'string' && GITHUB_LOGIN.test(user.login))
    .map((user) => user.login);
  return [...new Set(people)].map((login) => `@${login}`);
}

// The second line names the mabl agent's session, so workspaces sharing a token each get their own notice.
const sessionLineOf = (session) => (session ? `<!-- session ${encodeURIComponent(session)} -->` : null);
const noticeSessionLine = (text) => {
  const line = String(text).split(/\r?\n/, 2)[1] ?? '';
  return /^<!-- session \S+ -->$/.test(line) ? line : null;
};

export function unmergedNotice({branches, payload, session = ''}) {
  const mentions = mentionsOf(payload);
  const sessionLine = sessionLineOf(session);
  return [
    UNMERGED_MARKER,
    ...(sessionLine ? [sessionLine] : []),
    `${mentions.length > 0 ? `${mentions.join(' ')}: ` : ''}this pull request merged, but mabl couldn't merge its mabl branch into master, so master's tests don't have its test changes yet. Other pull requests' checks can fail on those tests until the branch is merged.`,
    '',
    ...branches.map(unmergedLine),
  ].join('\n');
}

// A new comment, so that GitHub notifies the people it names, where an edit to the report comment notifies nobody.
// Posted once per pull request and mabl session: a re-run finds it and posts nothing.
async function postUnmergedNotice({env, number, payload, branches, fetchImpl}) {
  const [owner, name] = String(env.GITHUB_REPOSITORY ?? '').split('/');
  const graphql = githubGraphql({env, fetchImpl});
  const session = String(env.CHANGE_VALIDATION_SESSION ?? '');
  const {subject, comment} = await findOwnComment({
    graphql,
    owner,
    name,
    number,
    matches: (body) => firstLine(body) === UNMERGED_MARKER && noticeSessionLine(body) === sessionLineOf(session),
  });
  if (comment) {
    return 'already posted';
  }
  await graphql(CREATE_MUTATION, {subject, body: unmergedNotice({branches, payload, session})});
  return 'posted';
}

function unmergedBranches(env) {
  try {
    const branches = JSON.parse(String(env.CHANGE_VALIDATION_UNMERGED ?? '') || '[]');
    return Array.isArray(branches) ? branches.filter(isObject) : [];
  } catch {
    return [];
  }
}

export async function main({env = process.env, fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now, print = (line) => process.stdout.write(`${line}\n`)} = {}) {
  const redact = redactor(env);
  const log = (line) => print(redact(escapeInvisible(line)));
  const warn = (message) => print(annotation('warning', shorten(redact(escapeInvisible(message)), MAX_ANNOTATION_CHARS), {title: TITLE}));
  let payload = null;
  try {
    payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? '', 'utf8'));
  } catch {
    payload = null;
  }
  const plan = commentPlan({env, payload});
  const apiUrl = apiUrlOf(env);
  if (!plan || !apiUrl) {
    return;
  }
  const number = Number(env.PULL_REQUEST_NUMBER);
  const commentLabel = `pull request #${number}'s comment`;
  const unmerged = plan === 'merged' ? unmergedBranches(env) : [];
  if (unmerged.length > 0) {
    try {
      log(`pull request #${number}'s unmerged branch notice: ${await postUnmergedNotice({env, number, payload, branches: unmerged, fetchImpl})}`);
    } catch (error) {
      warn(`pull request #${number}'s unmerged branch notice not posted: ${error.message}`);
    }
  }
  const apiKey = env.MABL_API_KEY ?? '';
  const workspaceId = String(env.MABL_WORKSPACE_ID ?? '').trim();
  if (!workspaceId) {
    log(`${commentLabel}: not posted, workspace-id is empty`);
    return;
  }
  const serverUrl = env.GITHUB_SERVER_URL || 'https://github.com';
  const request = {
    workspace_id: workspaceId,
    reference: {type: 'pull_request', id: `${repositoryIdOf(serverUrl, env.GITHUB_REPOSITORY ?? '')}#${number}`},
    trusted_providers: 'caller',
    format: 'markdown',
  };
  const minutesText = String(env.COMMENT_WAIT_MINUTES ?? '').trim();
  const minutes = /^[0-9]+$/.test(minutesText) ? Number(minutesText) : DEFAULT_WAIT_MINUTES;
  const deadline = now() + minutes * MINUTE_MS;
  const noticeWanted = env.GITHUB_EVENT_NAME === 'pull_request' && plan === 'wait';
  const render = (report, pullRequestHead) =>
    commentBody(report, {pullRequestHead: noticeWanted ? pullRequestHead : null, triggerWord: env.CHANGE_VALIDATION_TRIGGER_WORD});
  // A merged pull request's comment is read and posted again after one interval: a merge queue run that
  // read the report before the merge may post after this run's first write, and a single read may fail.
  const maxReads = {once: 1, merged: 2}[plan] ?? Infinity;
  // The report's status leaves out stages another sender requested, though its markdown shows them.
  const othersMoving = async () => {
    const answer = await readReport({apiUrl, apiKey, request: {workspace_id: workspaceId, reference: request.reference, trusted_providers: 'any'}, fetchImpl});
    if (answer.status >= 200 && answer.status < 300) {
      return isObject(answer.body) && (checksMoving(answer.body) || requestedChecks(answer.body).some(awaitsWaivedAnalysis));
    }
    return answer.status < 400 || answer.status >= 500 || answer.status === 429;
  };
  let othersSettled = false;
  for (let reads = 1; ; reads += 1) {
    const answer = await readReport({apiUrl, apiKey, request, fetchImpl});
    const ok = answer.status >= 200 && answer.status < 300;
    const reason = ok ? unreadableReason(answer.body) : null;
    // Expected before the pull request's first stage request, so a log line, not a warning.
    if (sendsNothing(env) && answer.status === 404 && answer.body?.error_code === NO_CHANGE_AGENT) {
      log(`${commentLabel}: not posted, mabl has no report for it yet`);
      return;
    }
    if (answer.status >= 400 && answer.status < 500 && answer.status !== 429) {
      warn(`${commentLabel} not posted: mabl's report read answered ${describeAnswer(answer)}`);
      return;
    }
    if (ok && !reason) {
      let posted = false;
      let latestReport = answer.body;
      try {
        // Without a request of its own, this run can hold an older report than a sending run just wrote.
        const reread = sendsNothing(env)
          ? async () => {
              const secondRead = await readReport({apiUrl, apiKey, request, fetchImpl});
              return secondRead.status >= 200 && secondRead.status < 300 && !unreadableReason(secondRead.body) ? secondRead.body : null;
            }
          : undefined;
        const upserted = await upsertComment({env, number, report: answer.body, fetchImpl, reread, render});
        latestReport = upserted.latestReport;
        log(`${commentLabel}: ${upserted.effect}`);
        posted = true;
      } catch (error) {
        if (error.forbidden) {
          warn(`${commentLabel} not posted: the token can't comment (${error.message}); it needs pull-requests: write`);
          return;
        }
        log(`${commentLabel}: not posted this time (${error.message})`);
      }
      if (plan === 'wait' && posted && analysesSettled(latestReport) && !checksMoving(latestReport)) {
        if (othersSettled) {
          return;
        }
        othersSettled = !(await othersMoving());
        // The report just posted may predate the last of those results, so it is read and posted once more.
        if (othersSettled) {
          continue;
        }
      } else {
        othersSettled = false;
      }
    } else {
      log(`${commentLabel}: skipped a read, mabl answered ${ok ? reason : describeAnswer(answer)}`);
    }
    if (reads >= maxReads || (plan === 'wait' && now() >= deadline)) {
      log(`${commentLabel}: stopped`);
      return;
    }
    await sleep(plan === 'wait' ? Math.min(POLL_INTERVAL_MS, deadline - now()) : POLL_INTERVAL_MS);
  }
}
