import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

// The real React + Edge smoke exercises the rendered nodes and polling loop.
// These checks protect properties that are easy to lose when tuning the UI:
// no perpetual CSS pulse, no resurrected raise-message receipt, and no new
// state object when a broadcast/poll carried nothing new.
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

test('v0.34 UI has no perpetual CSS animation and no priority-receipt presentation', () => {
  assert.doesNotMatch(source, /animation\s*:[^;{}]*\binfinite\b/, 'no element flashes forever while the user sends follow-ups');
  assert.doesNotMatch(source, /@keyframes\s+cdv-/, 'obsolete receipt/live/conflict keyframes are deleted with their nodes');
  assert.doesNotMatch(source, /cdv-entry-receipt|usePrimaryReceipt|primary_receipt|primaryReceipt/, 'the priority receipt projection, RPC polling and DOM are gone');
  assert.doesNotMatch(source, /已插话|已优先排队|已捕获|当前模型步结束后优先处理|当前步结束后优先处理/, 'old raise/interject copy is not left behind in the client');
  assert.equal(existsSync(new URL('../lib/primary-inbox.js', import.meta.url)), false, 'the remove/steer/followup reordering module is deleted');
});

test('equal host snapshots preserve the previous state object', () => {
  const poll = source.slice(source.indexOf('const refresh = useCallback('), source.indexOf('useEffect(() => {', source.indexOf('const refresh = useCallback(')));
  assert.ok(poll.length > 100, 'the periodic refresh exists');
  assert.match(poll, /JSON\.stringify\(prev\.view\) === JSON\.stringify\(data\.state\) && !prev\.error\) return prev;/, 'a periodic poll with no changes keeps the old state so React can bail out');
  assert.match(poll, /if \(prev\.view && JSON\.stringify\(prev\.view\) === JSON\.stringify\(data\.state\) && !prev\.error\) return prev;/, 'the unchanged poll branch returns the identical object');
  const sync = source.slice(source.indexOf('const onSync = (event) =>'), source.indexOf("window.addEventListener('codrive:state', onSync)"));
  assert.ok(sync.length > 100, 'the cross-surface sync listener exists');
  assert.match(sync, /prev\.view === detail\.state \|\| JSON\.stringify\(prev\.view\) === JSON\.stringify\(detail\.state\)/, 'an equal direct or cloned broadcast must not allocate a new view');
  assert.match(sync, /return unchanged \? prev : \{ \.\.\.prev, view: detail\.state, error: '' \}/, 'the unchanged branch returns the identical state object');
});

test('v0.34.1 cross-project center folds locally and keeps workspace folds independent', () => {
  const itemStart = source.indexOf('function ProjectItem(');
  const panelStart = source.indexOf('function ContinuityPanel(');
  const flowStart = source.indexOf('function FlowTab(', panelStart);
  assert.ok(itemStart > 0 && panelStart > itemStart && flowStart > panelStart, 'the project item and continuity panel anchors exist');
  const item = source.slice(itemStart, panelStart);
  const panel = source.slice(panelStart, flowStart);

  // The outer disclosure is local component state initialized false on every
  // mount, never a stored preference or a derivative of compact mode.
  assert.match(panel, /const \[projectsOpen, setProjectsOpen\] = useState\(false\);/, 'the whole center is folded on each mount');
  assert.match(panel, /const \[artifactsOpen, setArtifactsOpen\] = useState\(!compact\);/, 'its nested artifact fold still follows the detailed/compact preference');
  assert.doesNotMatch(panel, /localStorage|sessionStorage|readStoredFlag|writeStoredFlag/, 'fold state cannot be remembered across a refresh');
  assert.match(panel, /h\('details', \{ open: projectsOpen, className: 'cdv-projects-center', 'data-testid': 'projects-center' \}/, 'the center is a controlled native details');
  assert.match(panel, /h\('summary', \{ className: 'cdv-projects-summary', 'data-testid': 'projects-center-summary', onClick: \(event\) => \{ event\.preventDefault\(\); setProjectsOpen\(\(value\) => !value\); \}/, 'clicking its summary toggles only the outer center');
  assert.match(panel, /'data-testid': 'projects-center-chevron', 'aria-hidden': 'true' \}\)/, 'the painted outer arrow is decorative and precedes the label');
  assert.match(panel, /h\('span', \{ className: 'cdv-projects-title', 'data-testid': 'projects-center-title' \}, `跨项目任务中心（\$\{projects\.length\}）`\)/, 'the title is one plain label with the live count');
  assert.match(panel, /projectsOpen && h\('div', \{ className: 'cdv-projects-body', 'data-testid': 'projects-center-body' \}/, 'workspace rows and artifacts mount only while the outer center is open');
  assert.ok(panel.indexOf("'data-testid': 'projects-center-body'") < panel.indexOf("'data-testid': 'artifact-space'"), 'the artifact area is owned by the conditional body');
  assert.doesNotMatch(panel, /open:\s*(?:!compact|true)\b/, 'no hard-coded open attribute resurrects the old expanded center or artifact area');
  assert.match(panel, /h\('details', \{ open: artifactsOpen, 'data-testid': 'artifact-space' \}/, 'the nested artifact disclosure has its own controlled open state');
  assert.match(panel, /onClick: \(event\) => \{ event\.preventDefault\(\); setArtifactsOpen\(\(value\) => !value\); \}/, 'opening or closing artifacts does not toggle the outer center');

  // A workspace row is now controlled by the still-mounted panel. Opening the
  // center must never initialize any row to expanded, and collapsing the
  // center must not throw away which rows the human opened in this view.
  assert.doesNotMatch(item, /useState|localStorage|sessionStorage|readStoredFlag|writeStoredFlag/, 'workspace rows keep no independent or persistent folded-state store');
  assert.match(item, /function ProjectItem\(\{ project, current, openSession, expanded, onToggle \}\)/, 'the row receives its expanded flag and toggle from the panel');
  assert.match(item, /const body = expanded \? \[/, 'task rows are built only when expanded');
  assert.match(item, /open: expanded \},/, 'the row is a controlled native details');
  assert.match(item, /onClick: \(event\) => \{ event\.preventDefault\(\); onToggle\(\); \}/, 'the row summary calls only its own toggle');
  assert.match(panel, /const \[openProjects, setOpenProjects\] = useState\(\(\) => new Set\(\)\);/, 'opened workspaces start as the empty set, independent of the outer fold');
  assert.match(panel, /expanded: openProjects\.has\(String\(p\.key \|\| ''\)\), onToggle: \(\) => toggleProject\(String\(p\.key \|\| ''\)\)/, 'each workspace reads its own key from the shared view-local set');
  assert.match(source, /\.cdv-projects-center\[open\] > \.cdv-projects-summary \.cdv-project-chevron::before\{transform:rotate\(90deg\);\}/, 'only the outer arrow rotates when the outer disclosure opens');
});
