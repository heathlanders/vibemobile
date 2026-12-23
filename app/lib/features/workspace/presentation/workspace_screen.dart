import 'dart:async';
import 'dart:io';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/providers.dart';
import '../../../core/session_attention.dart';
import '../../../core/shown.dart';
import '../../../core/spacing.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../chat/data/file_edits_api.dart';
import '../../chat/presentation/changed_files_sheet.dart';
import '../../chat/presentation/chat_screen.dart';
import '../../dashboard/presentation/desktop_shell.dart';
import '../../chat/presentation/file_browser_screen.dart';
import '../../editor/presentation/code_editor_screen.dart';
import '../../editor/presentation/editor_controller.dart';
import '../../editor/presentation/editor_opener.dart';
import '../../editor/window/editor_launcher.dart';
import '../../files/data/project_files_api.dart';
import '../../multichat/presentation/multi_chat_screen.dart';
import '../../projects/data/git_api.dart';
import '../../projects/presentation/new_project_screen.dart';
import '../../projects/presentation/project_page.dart';
import '../../sessions/data/session_api.dart';
import '../../sessions/domain/session.dart';
import '../../sessions/presentation/model_picker.dart';
import '../../system/data/system_api.dart';
import '../../terminal/presentation/terminal_screen.dart';
import '../../usage/presentation/plan_usage_meter.dart';
import '../../usage/presentation/usage_screen.dart';
import '../data/workspace_prefs.dart';
import '../domain/work_tab.dart';
import 'command_palette.dart';
import 'project_menus.dart';

/// Desktop workspace (ADR 0015, roadmap phase 1): projects + sessions on the
/// left, sessions as tabs in the middle (optionally split in two), the active
/// chat's changed files on the right.
///
/// Every open tab stays mounted so its socket, scrollback and draft survive tab
/// switches; hidden tabs sit under `Visibility(maintainState)`, which also
/// disables their tickers — ChatScreen reads that to keep notifying for prompts
/// in tabs you can't see. A GlobalKey per tab lets a session move between the
/// visible panes and the hidden stack without being rebuilt.
class WorkspaceScreen extends StatefulWidget {
  const WorkspaceScreen({super.key, required this.creds, this.onUsage});
  final Creds creds;

  /// The sidebar's plan meter was tapped; null pushes the Usage screen.
  final VoidCallback? onUsage;

  /// Open tabs cap when the daemon doesn't report its limits (older daemon, or the fetch failed).
  /// Normally the cap is the server's live caps, `claude + terminal` (proposal 86).
  static const fallbackMaxTabs = 8;

  @override
  State<WorkspaceScreen> createState() => _WorkspaceScreenState();
}

class _WorkspaceScreenState extends State<WorkspaceScreen> {
  late final SessionApi _api = SessionApi(dioFor(widget.creds));
  late Future<List<Project>> _projects = _api.projects();
  List<AgentPreset> _presets = const [];

  final _tabs = <WorkTab>[];
  final _keys = <String, GlobalKey>{};
  // One widget instance per tab: a workspace rebuild (tab click, sidebar poll) then skips
  // the chats themselves instead of rebuilding every open one.
  final _pages = <String, Widget>{};
  final _titles = <String, String>{}; // live display titles from open chats (ADR 0009)
  String? _active;
  String? _split; // second visible tab, right pane
  int _maxTabs = WorkspaceScreen.fallbackMaxTabs; // each tab holds a live socket; see _loadCap
  late final Future<void> _cap = _loadCap();
  final _collapsed = <String>{}; // group keys (project ids) folded in the strip
  final _names = <String, String>{}; // project id → name, for group headers
  bool _showChanges = true;
  final _scaffoldKey = GlobalKey<ScaffoldState>(); // compact mode: sidebar drawer
  int _sidebarGen = 0; // bump → expanded project lists refetch

  // Sessions started elsewhere (the phone, a `vc` on the PC) show up without a
  // manual Refresh: expanded lists refetch on a slow poll while the workspace is
  // on screen, and everything refetches when the window regains focus.
  late final Timer _poll = Timer.periodic(const Duration(seconds: 15), (_) {
    if (mounted && TickerMode.valuesOf(context).enabled) setState(() => _sidebarGen++);
  });
  late final AppLifecycleListener _lifecycle = AppLifecycleListener(onResume: _refreshSidebar);

  @override
  void initState() {
    super.initState();
    _poll;
    _lifecycle;
    _loadPresets();
    _trackNames();
    _cap;
    DesktopNav.openInWorkspace = (s) {
      if (mounted) _open(s);
    };
    _restore();
  }

  @override
  void didUpdateWidget(WorkspaceScreen old) {
    super.didUpdateWidget(old);
    if (old.creds != widget.creds) {
      _pages.clear();
      _changes.clear();
    }
  }

  @override
  void dispose() {
    DesktopNav.openInWorkspace = null;
    _poll.cancel();
    _lifecycle.dispose();
    super.dispose();
  }

  void _refreshSidebar() {
    setState(() {
      _projects = _api.projects();
      _sidebarGen++;
    });
    _loadPresets();
    _trackNames();
  }

  void _trackNames() {
    _projects.then((ps) {
      if (mounted) setState(() => _names..clear()..addEntries(ps.map((p) => MapEntry(p.id, p.label))));
    }).catchError((_) {/* the sidebar shows the error; headers fall back to the id */});
  }

  /// Tab cap = the server's live caps (`GET /system` limits); [WorkspaceScreen.fallbackMaxTabs] when absent.
  Future<void> _loadCap() async {
    try {
      final s = await SystemApi(dioFor(widget.creds)).snapshot();
      final c = s.claudeLimit, t = s.terminalLimit;
      if (c != null && t != null && c + t > 0) _maxTabs = c + t;
    } catch (_) {/* keep the fallback */}
  }

  Future<void> _loadPresets() async {
    final presets = await _api.presets().catchError((_) => <AgentPreset>[]);
    if (mounted) setState(() => _presets = presets);
  }

  Future<void> _restore() async {
    try {
      final (ids, active) = await WorkspacePrefs.load();
      final collapsed = await WorkspacePrefs.loadCollapsed();
      if (ids.isEmpty) return;
      await _cap;
      final byId = {for (final s in await _api.allSessions()) s.id: s};
      if (!mounted) return;
      setState(() {
        _collapsed.addAll(collapsed);
        for (final id in ids) {
          if (_tabs.length >= _maxTabs) break;
          final f = parseFileTabId(id);
          if (f != null) {
            // Windows keeps files in the editor window: forward old file tabs once, then drop them.
            if (Platform.isWindows) {
              openInEditorWindow(f.$1, f.$2);
              continue;
            }
            _add(WorkTab.file(EditorTarget(ProjectFilesApi(dioFor(widget.creds), f.$1), f.$2)));
            continue;
          }
          final s = byId[id];
          if (s != null && s.canOpen) _add(WorkTab.session(s));
        }
        _active = _tabs.any((t) => t.id == active) ? active : _tabs.firstOrNull?.id;
        _expandActive();
      });
      _persist();
    } catch (_) {/* offline at launch — start with no tabs */}
  }

  void _add(WorkTab t) {
    _tabs.add(t);
    _keys[t.id] = GlobalKey();
    _regroup();
  }

  /// Group key of a tab: its project id; file tabs have no project and share [_filesGroup].
  static const _filesGroup = 'files';
  String _groupKey(WorkTab t) => t.session?.projectId ?? _filesGroup;

  /// Keeps each project's tabs contiguous: groups in first-open order, tabs in order within a group
  /// (a new tab lands at the end of its group), file tabs last. Stable, so restored order is kept.
  void _regroup() {
    final order = <String>[];
    for (final t in _tabs) {
      final k = _groupKey(t);
      if (!order.contains(k)) order.add(k);
    }
    if (order.remove(_filesGroup)) order.add(_filesGroup);
    final sorted = [for (final k in order) ..._tabs.where((t) => _groupKey(t) == k)];
    _tabs..clear()..addAll(sorted);
  }

  /// The active tab's group never stays folded.
  void _expandActive() {
    final a = _tab(_active);
    if (a != null) _collapsed.remove(_groupKey(a));
  }

  void _persist() => WorkspacePrefs.save([for (final t in _tabs) t.id], _active, collapsed: _collapsed);

  void _toggleGroup(String key) {
    if (_collapsed.contains(key)) {
      setState(() => _collapsed.remove(key));
    } else if (_groupKey(_tab(_active) ?? _tabs.first) != key) {
      setState(() => _collapsed.add(key)); // the active tab's group can't fold
    } else {
      return;
    }
    _persist();
  }

  void _moveGroup(String key, int to) {
    final order = <String>[];
    for (final t in _tabs) {
      if (!order.contains(_groupKey(t))) order.add(_groupKey(t));
    }
    if (!order.remove(key)) return;
    order.insert(to.clamp(0, order.length), key);
    final sorted = [for (final k in order) ..._tabs.where((t) => _groupKey(t) == k)];
    setState(() => _tabs..clear()..addAll(sorted));
    _regroup(); // file tabs stay last
    _persist();
  }

  /// Detaches every tab of the group (a dirty file asks first).
  Future<void> _closeGroup(String key) async {
    for (final id in [for (final t in _tabs.where((t) => _groupKey(t) == key)) t.id]) {
      if (!mounted) return;
      await _requestClose(id);
    }
  }

  WorkTab? _tab(String? id) => id == null ? null : _tabs.where((t) => t.id == id).firstOrNull;

  void _open(Session s) {
    _scaffoldKey.currentState?.closeDrawer();
    if (_tab(s.id) == null) {
      if (_tabs.length >= _maxTabs) {
        _snack('Close a tab first (max $_maxTabs).');
        return;
      }
      _add(WorkTab.session(s));
    }
    _select(s.id);
  }

  /// Opens [path] as a file tab (or focuses it if already open). On Windows it goes to the
  /// separate editor window instead (proposal 62).
  void _openFile(ProjectFilesApi api, String path, {int? line}) {
    if (Platform.isWindows) {
      openInEditorWindow(api.scope, path, line: line);
      return;
    }
    final tab = WorkTab.file(EditorTarget(api, path, line: line));
    if (_tab(tab.id) == null) {
      if (_tabs.length >= _maxTabs) {
        _snack('Close a tab first (max $_maxTabs).');
        return;
      }
      _add(tab);
    }
    _select(tab.id);
  }

  /// Closes [id]; a file with unsaved edits asks first.
  Future<void> _requestClose(String id) async {
    final f = _tab(id)?.file;
    if (f != null && ProviderScope.containerOf(context).read(editorDocProvider(f)).dirty) {
      final discard = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: Text('Discard unsaved changes to ${f.path.split('/').last}?'),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Keep editing')),
            FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Discard')),
          ],
        ),
      );
      if (discard != true) return;
    }
    if (mounted) _closeTab(id);
  }

  /// Make [id] the left pane. Picking the right pane's tab swaps the two.
  void _select(String id) {
    setState(() {
      if (id == _split) _split = _active;
      _active = id;
      _expandActive();
    });
    _persist();
  }

  /// Detach only — the daemon session stays live (Close inside the session
  /// deletes it, then calls this).
  void _closeTab(String id) {
    final i = _tabs.indexWhere((t) => t.id == id);
    if (i < 0) return;
    setState(() {
      _tabs.removeAt(i);
      _keys.remove(id);
      _pages.remove(id);
      _changes.remove(id);
      _titles.remove(id);
      if (_split == id) _split = null;
      if (_active == id) {
        _active = _split ?? (_tabs.isEmpty ? null : _tabs[i.clamp(0, _tabs.length - 1)].id);
        if (_split == _active) _split = null;
        _expandActive();
      }
      _sidebarGen++;
    });
    _persist();
  }

  /// Open [s] in the right pane (a new split), keeping the current left pane.
  void _openSplit(Session s) {
    if (_active == null || _active == s.id) return _open(s);
    if (_tab(s.id) == null) {
      if (_tabs.length >= _maxTabs) {
        _snack('Close a tab first (max $_maxTabs).');
        return;
      }
      _add(WorkTab.session(s));
    }
    setState(() => _split = s.id);
    _persist();
  }

  /// The shared session menu (proposal 79 U1) plus the workspace's own split/close items.
  List<Widget> _sessionItems(Session s) => sessionMenuItems(
        context,
        s,
        api: _api,
        onOpen: _open,
        onChanged: () {
          if (mounted) setState(() => _sidebarGen++);
        },
        onDeleted: (s) => _closeTab(s.id), // no-op if it wasn't open
        extra: [
          MenuItemButton(
            leadingIcon: const Icon(Icons.vertical_split_outlined, size: 18),
            onPressed: () => _openSplit(s),
            child: const Text('Open in new split'),
          ),
          if (_tab(s.id) != null)
            MenuItemButton(
              leadingIcon: const Icon(Icons.close, size: 18),
              onPressed: () => _requestClose(s.id),
              child: const Text('Close tab'),
            ),
          if (_tab(s.id) != null && _tabs.where((t) => _groupKey(t) == s.projectId).length > 1)
            MenuItemButton(
              leadingIcon: const Icon(Icons.close_fullscreen, size: 18),
              onPressed: () => _closeGroup(s.projectId),
              child: const Text('Close group'),
            ),
        ],
      );

  /// Drag-reorder in the tab strip. Order only — panes and active/split are
  /// keyed by id, so nothing remounts.
  void _reorder(int from, int to) {
    if (from == to) return;
    setState(() => _tabs.insert(to, _tabs.removeAt(from)));
    _persist();
  }

  void _cycle(int delta) {
    if (_tabs.length < 2) return;
    final i = _tabs.indexWhere((t) => t.id == _active);
    _select(_tabs[(i + delta) % _tabs.length].id);
  }

  /// Compact windows hide the split view and changes pane (state is kept).
  bool get _compact => DesktopShell.isCompact(context);

  void _toggleSplit() {
    if (_compact) return;
    if (_split != null) {
      setState(() => _split = null);
      return;
    }
    final others = _tabs.where((t) => t.id != _active).toList();
    if (others.isEmpty) {
      _snack('Open a second session to split.');
      return;
    }
    final i = _tabs.indexWhere((t) => t.id == _active);
    setState(() => _split = _tabs[(i + 1) % _tabs.length].id);
  }

  /// New session in [p]: a chat (model picked first), a plain terminal, or an
  /// agent CLI terminal ([preset], ADR 0016).
  Future<void> _create(Project p, String kind, {String? preset, bool worktree = false}) async {
    String? model;
    if (kind == 'claude') {
      final choice = await chooseModel(context, _api);
      if (choice == null) return;
      model = choice.id;
    }
    try {
      final s = await _api.create(p.id, kind: kind, model: model, preset: preset, worktree: worktree);
      if (!mounted) return;
      setState(() => _sidebarGen++);
      _open(s);
    } catch (e) {
      _snack('$e');
    }
  }

  /// The shared project menu (proposal 79 U1); files open as tabs here.
  ProjectMenuHost get _projectHost => ProjectMenuHost(
        creds: widget.creds,
        api: _api,
        presets: _presets,
        create: _create,
        overview: _overview,
        files: (p) => openProjectFiles(context, widget.creds, p, onOpenFile: (api, path) {
          Navigator.of(context).pop(); // the browser; the file opens as a tab behind it
          _openFile(api, path);
        }),
        changed: () {
          if (mounted) setState(() => _sidebarGen++);
        },
      );

  /// The project page; a session picked there opens as a tab behind it.
  void _overview(Project p) {
    _scaffoldKey.currentState?.closeDrawer();
    openProjectPage(
      context,
      widget.creds,
      p,
      onOpenSession: (s) {
        Navigator.of(context).pop();
        _open(s);
      },
      onOpenArchivedSessions: (_) => Navigator.of(context).pop(), // the sidebar holds the folder
    );
  }

  /// '+ Project' (proposal 17): create one, then list it.
  Future<void> _newProject() async {
    final project = await Navigator.of(context).push<Project>(sharedAxisRoute(NewProjectScreen(creds: widget.creds)));
    if (project != null && mounted) _refreshSidebar();
  }

  void _usage() {
    final onUsage = widget.onUsage;
    if (onUsage != null) return onUsage();
    Navigator.of(context).push(sharedAxisRoute(UsageScreen(creds: widget.creds)));
  }

  Future<void> _palette() async {
    final s = await showCommandPalette(context, widget.creds, commands: [
      // Off the rail since proposal 79 U1; reachable from here.
      PaletteCommand('Multi-chat', Icons.grid_view_outlined,
          () => Navigator.of(context).push(sharedAxisRoute(MultiChatScreen(creds: widget.creds)))),
    ]);
    if (s != null && mounted) _open(s);
  }

  void _snack(String msg) {
    if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
  }

  void _retitle(String id, String title) {
    if (mounted && _titles[id] != title) setState(() => _titles[id] = title);
  }

  // One changes pane per chat tab visited, hidden rather than thrown away, so coming back
  // to a tab shows its list at once and refreshes behind it.
  final _changes = <String, Widget>{};
  Widget _changesPanes(WorkTab active) {
    _changes[active.id] ??= _ChangesPane(creds: widget.creds, session: active.session!);
    return Stack(fit: StackFit.expand, children: [
      for (final MapEntry(key: id, value: pane) in _changes.entries)
        Visibility(key: ValueKey('changes-$id'), visible: id == active.id, maintainState: true, child: pane),
    ]);
  }

  Widget _page(WorkTab t) => _pages[t.id] ??= _buildPage(t);

  Widget _buildPage(WorkTab t) {
    final f = t.file;
    if (f != null) {
      return KeyedSubtree(key: _keys[t.id], child: CodeEditorScreen(api: f.api, path: f.path, line: f.line, embedded: true));
    }
    return _sessionPage(t.session!);
  }

  Widget _sessionPage(Session s) => KeyedSubtree(
        key: _keys[s.id],
        child: s.kind == 'claude'
            ? ChatScreen(
                creds: widget.creds,
                session: s,
                onClose: () => _closeTab(s.id),
                onTitle: (t) => _retitle(s.id, t),
                onOpenSession: _open,
              )
            : TerminalScreen(creds: widget.creds, session: s, onClose: () => _closeTab(s.id)),
      );

  Widget _panes() {
    final visible = [_tab(_active), _compact ? null : _tab(_split)].nonNulls.toList();
    if (visible.isEmpty) {
      return const EmptyState(
        icon: Icons.tab_outlined,
        title: 'No session open',
        hint: 'Pick one on the left, or press Ctrl+K.',
      );
    }
    // Every tab keeps its own slot in the stack and is only shown, hidden or resized there:
    // moving a chat to another parent on each click would rebuild it whole.
    return LayoutBuilder(builder: (context, box) {
      final split = visible.length > 1;
      final pane = split ? (box.maxWidth - 1) / 2 : box.maxWidth;
      return Stack(children: [
        for (final t in _tabs)
          Positioned(
            key: ValueKey('pane-${t.id}'),
            left: split && t == visible[1] ? pane + 1 : 0,
            top: 0,
            bottom: 0,
            width: pane,
            child: Visibility(visible: visible.contains(t), maintainState: true, child: _page(t)),
          ),
        if (split) Positioned(left: pane, top: 0, bottom: 0, width: 1, child: const VerticalDivider(width: 1)),
      ]);
    });
  }

  // Reused until something it shows changes, so switching tabs doesn't rebuild every
  // project and session row. The menus read the current state when they open.
  Widget? _sidebarWidget;
  (Creds, Future<List<Project>>, int, String)? _sidebarKey;
  Widget _sidebar() {
    final openIds = {for (final t in _tabs) t.id};
    final key = (widget.creds, _projects, _sidebarGen, (openIds.toList()..sort()).join(' '));
    if (key == _sidebarKey) return _sidebarWidget!;
    _sidebarKey = key;
    return _sidebarWidget = _Sidebar(
      creds: widget.creds,
      projects: _projects,
      api: _api,
      generation: _sidebarGen,
      openIds: openIds,
      onOpen: _open,
      projectMenu: (p) => projectMenuItems(context, p, _projectHost),
      sessionMenu: _sessionItems,
      onOverview: _overview,
      onNewProject: _newProject,
      onUsage: _usage,
      onRefresh: _refreshSidebar,
    );
  }

  @override
  Widget build(BuildContext context) {
    final active = _tab(_active);
    final compact = _compact;
    final sidebar = _sidebar();
    return CallbackShortcuts(
      bindings: {
        const SingleActivator(LogicalKeyboardKey.keyK, control: true): _palette,
        const SingleActivator(LogicalKeyboardKey.tab, control: true): () => _cycle(1),
        const SingleActivator(LogicalKeyboardKey.tab, control: true, shift: true): () => _cycle(-1),
        const SingleActivator(LogicalKeyboardKey.keyW, control: true): () {
          if (_active != null) _requestClose(_active!);
        },
        const SingleActivator(LogicalKeyboardKey.backslash, control: true): _toggleSplit,
      },
      child: Focus(
        autofocus: true,
        child: Scaffold(
          key: _scaffoldKey,
          drawer: compact ? Drawer(width: 280, child: SafeArea(child: sidebar)) : null,
          body: Row(children: [
            if (!compact) SizedBox(width: 260, child: sidebar),
            if (!compact) const VerticalDivider(width: 1),
            Expanded(
              child: Column(children: [
                _TabStrip(
                  tabs: _tabs,
                  titles: _titles,
                  active: _active,
                  split: compact ? null : _split,
                  showChanges: _showChanges,
                  compact: compact,
                  onSelect: _select,
                  onClose: _requestClose,
                  onReorder: _reorder,
                  collapsed: _collapsed,
                  names: _names,
                  onToggleGroup: _toggleGroup,
                  onReorderGroup: _moveGroup,
                  onCloseGroup: _closeGroup,
                  onSplit: _toggleSplit,
                  onPalette: _palette,
                  onSidebar: () => _scaffoldKey.currentState?.openDrawer(),
                  onToggleChanges: () => setState(() => _showChanges = !_showChanges),
                ),
                const Divider(height: 1),
                Expanded(child: EditorOpener(open: _openFile, child: _panes())),
              ]),
            ),
            if (!compact && _showChanges && active?.session?.kind == 'claude') ...[
              const VerticalDivider(width: 1),
              SizedBox(
                width: 300,
                child: _changesPanes(active!),
              ),
            ],
          ]),
        ),
      ),
    );
  }
}

class _Sidebar extends StatelessWidget {
  const _Sidebar({
    required this.creds,
    required this.projects,
    required this.api,
    required this.generation,
    required this.openIds,
    required this.onOpen,
    required this.projectMenu,
    required this.sessionMenu,
    required this.onOverview,
    required this.onNewProject,
    required this.onUsage,
    required this.onRefresh,
  });

  final Creds creds;
  final Future<List<Project>> projects;
  final SessionApi api;
  final int generation;
  final Set<String> openIds;
  final void Function(Session) onOpen;
  final List<Widget> Function(Project) projectMenu;
  final List<Widget> Function(Session) sessionMenu;
  final void Function(Project) onOverview;
  final VoidCallback onNewProject;
  final VoidCallback onUsage;
  final VoidCallback onRefresh;

  @override
  Widget build(BuildContext context) {
    return Column(children: [
      ListTile(
        dense: true,
        title: Text('Projects', style: Theme.of(context).textTheme.titleSmall),
        trailing: Row(mainAxisSize: MainAxisSize.min, children: [
          TextButton.icon(icon: const Icon(Icons.add, size: 16), label: const Text('Project'), onPressed: onNewProject),
          IconButton(tooltip: 'Refresh', icon: const Icon(Icons.refresh, size: 18), onPressed: onRefresh),
        ]),
      ),
      Expanded(
        child: FutureBuilder<List<Project>>(
          future: projects,
          builder: (context, snap) {
            if (snap.hasError) return ErrorBody(message: '${snap.error}');
            if (!snap.hasData) return const SkeletonList(rows: 5);
            return ListView(children: [
              for (final p in snap.data!)
                ActionMenu(
                  key: ValueKey('project-${p.id}'),
                  tooltip: 'Project actions',
                  menuChildren: () => projectMenu(p),
                  builder: (context, more) => ExpansionTile(
                    key: PageStorageKey(p.id),
                    dense: true,
                    leading: const Icon(Icons.folder_outlined, size: 18),
                    // The name opens the project page; the rest of the row expands it.
                    title: Align(
                      alignment: AlignmentDirectional.centerStart,
                      child: InkWell(
                        onTap: () => onOverview(p),
                        child: Text(p.label, overflow: TextOverflow.ellipsis),
                      ),
                    ),
                    subtitle: p.gitBranch == null ? null : Text(p.gitBranch!, overflow: TextOverflow.ellipsis),
                    trailing: Row(mainAxisSize: MainAxisSize.min, children: [
                      more,
                      const _ExpandIcon(),
                    ]),
                    children: [
                      _ProjectSessions(
                        key: ValueKey(p.id),
                        generation: generation,
                        project: p,
                        api: api,
                        openIds: openIds,
                        onOpen: onOpen,
                        sessionMenu: sessionMenu,
                      ),
                    ],
                  ),
                ),
            ]);
          },
        ),
      ),
      const Divider(height: 1),
      // Max-plan 5h/7d meters (ADR 0020); tap → Usage.
      Padding(
        padding: const EdgeInsets.all(Spacing.sm),
        child: PlanUsageMeter(creds: creds, onTap: onUsage),
      ),
    ]);
  }
}

/// A custom ExpansionTile trailing replaces the default chevron; this puts it back,
/// turning with the tile.
class _ExpandIcon extends StatelessWidget {
  const _ExpandIcon();

  @override
  Widget build(BuildContext context) {
    final c = ExpansibleController.maybeOf(context);
    if (c == null) return const Icon(Icons.expand_more);
    return ListenableBuilder(
      listenable: c,
      builder: (_, _) => AnimatedRotation(turns: c.isExpanded ? 0.5 : 0, duration: Motion.fast, child: const Icon(Icons.expand_more)),
    );
  }
}

/// A project's live sessions, the rest in the "Archived sessions" folder (proposal 79 U1).
/// Fetched when the tile is first expanded; refetched when [generation] changes,
/// keeping the old list on screen meanwhile (no spinner flash on each poll).
class _ProjectSessions extends StatefulWidget {
  const _ProjectSessions({
    super.key,
    required this.generation,
    required this.project,
    required this.api,
    required this.openIds,
    required this.onOpen,
    required this.sessionMenu,
  });

  final int generation;
  final Project project;
  final SessionApi api;
  final Set<String> openIds;
  final void Function(Session) onOpen;
  final List<Widget> Function(Session) sessionMenu;

  @override
  State<_ProjectSessions> createState() => _ProjectSessionsState();
}

class _ProjectSessionsState extends State<_ProjectSessions> {
  late Future<List<Session>> _sessions = _fetch();

  /// Openable sessions, newest first (ISO timestamps sort as strings).
  Future<List<Session>> _fetch() => widget.api.sessions(widget.project.id).then(
        (all) => all.where((s) => s.canOpen).toList()..sort((a, b) => b.createdAt.compareTo(a.createdAt)),
      );

  @override
  void didUpdateWidget(_ProjectSessions old) {
    super.didUpdateWidget(old);
    if (old.generation != widget.generation) _sessions = _fetch();
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return FutureBuilder<List<Session>>(
      future: _sessions,
      builder: (context, snap) {
        if (snap.hasError) return ErrorBody(message: '${snap.error}');
        if (!snap.hasData) return const LinearProgressIndicator(minHeight: 2);
        Widget tile(Session s) => ActionMenu(
              key: ValueKey('session-${s.id}'),
              tooltip: 'Session actions',
              menuChildren: () => widget.sessionMenu(s),
              builder: (context, more) => ListTile(
                dense: true,
                contentPadding: const EdgeInsets.only(left: Spacing.xl, right: Spacing.xs),
                selected: widget.openIds.contains(s.id),
                leading: Icon(
                  s.kind == 'claude' ? Icons.smart_toy_outlined : Icons.terminal,
                  size: 16,
                  color: s.isLive ? scheme.primary : null,
                ),
                title: Text(s.label, overflow: TextOverflow.ellipsis),
                subtitle: s.externalStatus != null
                    ? const Text('on PC')
                    : (s.worktreeBranch != null ? Text('isolated · ${s.worktreeBranch}', overflow: TextOverflow.ellipsis) : null),
                trailing: more,
                onTap: () => widget.onOpen(s),
              ),
            );
        if (snap.data!.isEmpty) {
          return const Padding(padding: EdgeInsets.all(Spacing.sm), child: Text('No sessions · New in ⋮'));
        }
        return LiveAndArchivedSessions(projectId: widget.project.id, sessions: snap.data!, tile: tile);
      },
    );
  }
}

class _TabStrip extends ConsumerStatefulWidget {
  const _TabStrip({
    required this.tabs,
    required this.titles,
    required this.active,
    required this.split,
    required this.showChanges,
    required this.compact,
    required this.collapsed,
    required this.names,
    required this.onSelect,
    required this.onClose,
    required this.onReorder,
    required this.onToggleGroup,
    required this.onReorderGroup,
    required this.onCloseGroup,
    required this.onSplit,
    required this.onPalette,
    required this.onSidebar,
    required this.onToggleChanges,
  });

  final List<WorkTab> tabs; // contiguous per project (the screen regroups on every change)
  final Map<String, String> titles; // live title by session id; beats the stale Session.title
  final String? active;
  final String? split;
  final bool showChanges;
  final bool compact; // split + changes disabled, sidebar button shown
  final Set<String> collapsed; // group keys
  final Map<String, String> names; // project id → name
  final void Function(String) onSelect;
  final void Function(String) onClose;
  final void Function(int from, int to) onReorder; // indices into [tabs], onReorderItem semantics
  final void Function(String key) onToggleGroup;
  final void Function(String key, int to) onReorderGroup;
  final void Function(String key) onCloseGroup;
  final VoidCallback onSplit;
  final VoidCallback onPalette;
  final VoidCallback onSidebar;
  final VoidCallback onToggleChanges;

  @override
  ConsumerState<_TabStrip> createState() => _TabStripState();
}

/// One strip item: a group header ([tab] null) or a tab of that group.
class _Entry {
  const _Entry(this.key, this.tab);
  final String key;
  final WorkTab? tab;
}

/// A circle with the project's initials, coloured from the theme by a stable hash of [id].
class _ProjectAvatar extends StatelessWidget {
  const _ProjectAvatar({required this.id, required this.name});
  final String id;
  final String name;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final pairs = [
      (scheme.primaryContainer, scheme.onPrimaryContainer),
      (scheme.secondaryContainer, scheme.onSecondaryContainer),
      (scheme.tertiaryContainer, scheme.onTertiaryContainer),
    ];
    final (bg, fg) = pairs[id.codeUnits.fold<int>(0, (a, c) => a + c) % pairs.length];
    final words = name.split(RegExp(r'[\s\-_/.]+')).where((w) => w.isNotEmpty).toList();
    final initials = words.isEmpty ? '?' : words.take(2).map((w) => w[0]).join().toUpperCase();
    return CircleAvatar(
      radius: 12,
      backgroundColor: bg,
      child: Text(initials, style: Theme.of(context).textTheme.labelSmall?.copyWith(color: fg)),
    );
  }
}

/// Tabs shrink to fit (label down to [_minLabel]); past that the strip
/// scrolls — mouse wheel, scrollbar — and keeps the active tab in view.
class _TabStripState extends ConsumerState<_TabStrip> {
  static const _maxLabel = 160.0;
  static const _minLabel = 40.0;
  static const _chrome = 76.0; // avatar + close icon + chip padding + outer padding, per tab
  static const _headerW = 56.0; // group header: >= 48 dp tap target plus padding

  final _scroll = ScrollController();

  @override
  void initState() {
    super.initState();
    _revealActive();
  }

  @override
  void didUpdateWidget(_TabStrip old) {
    super.didUpdateWidget(old);
    if (old.active != widget.active || old.tabs.length != widget.tabs.length) _revealActive();
  }

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  String _key(WorkTab t) => t.session?.projectId ?? 'files';

  /// Headers plus the tabs of expanded groups, in strip order.
  List<_Entry> _entries() {
    final out = <_Entry>[];
    String? last;
    for (final t in widget.tabs) {
      final k = _key(t);
      if (k != last) out.add(_Entry(k, null));
      last = k;
      if (!widget.collapsed.contains(k)) out.add(_Entry(k, t));
    }
    return out;
  }

  /// Scrolls the active tab into view. Every tab has the same width and every header another
  /// fixed one, so offsets come from the entry list.
  void _revealActive() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final entries = _entries();
      final i = entries.indexWhere((e) => e.tab?.id == widget.active);
      if (!mounted || !_scroll.hasClients || i < 0) return;
      final p = _scroll.position;
      final headers = entries.where((e) => e.tab == null).length;
      final tabs = entries.length - headers;
      final extent = (p.maxScrollExtent + p.viewportDimension - 2 * Spacing.xs - headers * _headerW) / tabs;
      final before = entries.take(i).where((e) => e.tab == null).length;
      final start = Spacing.xs + before * _headerW + (i - before) * extent;
      final end = start + extent;
      double? to;
      if (start < p.pixels) {
        to = start - Spacing.xs;
      } else if (end > p.pixels + p.viewportDimension) {
        to = end - p.viewportDimension + Spacing.xs;
      }
      if (to != null) {
        _scroll.animateTo(to.clamp(0, p.maxScrollExtent), duration: const Duration(milliseconds: 200), curve: Curves.easeOut);
      }
    });
  }

  /// A vertical mouse wheel doesn't move a horizontal list on desktop; map it.
  void _onWheel(PointerSignalEvent e) {
    if (e is! PointerScrollEvent || e.scrollDelta.dy == 0 || !_scroll.hasClients) return;
    final p = _scroll.position;
    _scroll.jumpTo((p.pixels + e.scrollDelta.dy).clamp(0, p.maxScrollExtent));
  }

  /// Maps a drag in the entry list to a group move (header) or an in-group tab move.
  void _onReorder(List<_Entry> entries, int from, int to) {
    final w = widget;
    final e = entries[from];
    final rest = [...entries]..removeAt(from);
    if (e.tab == null) {
      final end = to.clamp(0, rest.length);
      w.onReorderGroup(e.key, rest.take(end).where((x) => x.tab == null).length);
      return;
    }
    final head = rest.indexWhere((x) => x.tab == null && x.key == e.key);
    final n = rest.where((x) => x.tab != null && x.key == e.key).length + 1;
    final rel = (to - (head + 1)).clamp(0, n - 1);
    final first = w.tabs.indexWhere((t) => _key(t) == e.key);
    final fromIdx = w.tabs.indexWhere((t) => t.id == e.tab!.id);
    w.onReorder(fromIdx, first + rel);
  }

  Future<void> _headerMenu(Offset pos, String key) async {
    final box = Overlay.of(context).context.findRenderObject() as RenderBox;
    final choice = await showMenu<String>(
      context: context,
      position: RelativeRect.fromRect(pos & Size.zero, Offset.zero & box.size),
      items: const [PopupMenuItem(value: 'close', child: Text('Close group'))],
    );
    if (choice == 'close') widget.onCloseGroup(key);
  }

  Widget _header(String key, List<WorkTab> group, ColorScheme scheme, Map<String, Attention> attention) {
    final w = widget;
    final collapsed = w.collapsed.contains(key);
    final isFiles = group.first.session == null;
    final name = isFiles ? 'Files' : (w.names[key] ?? key);
    final n = group.length;
    final needsYou = collapsed && group.any((t) => attention.containsKey(t.id));
    final theme = Theme.of(context);
    return Tooltip(
      message: name,
      child: Semantics(
        button: true,
        excludeSemantics: true,
        label: '$name group, $n ${n == 1 ? 'tab' : 'tabs'}, ${collapsed ? 'collapsed' : 'expanded'}',
        onTap: () => w.onToggleGroup(key),
        child: GestureDetector(
          onSecondaryTapUp: (d) => _headerMenu(d.globalPosition, key),
          child: InkWell(
            borderRadius: BorderRadius.circular(Radii.sm),
            onTap: () => w.onToggleGroup(key),
            child: SizedBox(
              width: _headerW - 2 * Spacing.xs,
              height: w.compact ? 48 : 36,
              child: Center(
                child: Stack(clipBehavior: Clip.none, alignment: Alignment.center, children: [
                  if (isFiles)
                    const Icon(Icons.description_outlined, size: 20)
                  else
                    _ProjectAvatar(id: key, name: name),
                  if (collapsed)
                    PositionedDirectional(
                      end: -Spacing.xs,
                      bottom: -Spacing.xs,
                      child: Text('$n', key: ValueKey('group-count-$key'), style: theme.textTheme.labelSmall),
                    ),
                  if (needsYou)
                    PositionedDirectional(
                      end: -Spacing.xs,
                      top: -Spacing.xs,
                      child: Container(
                        key: ValueKey('group-attention-$key'),
                        width: 8,
                        height: 8,
                        decoration: BoxDecoration(color: scheme.error, shape: BoxShape.circle),
                      ),
                    ),
                ]),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _chip(WorkTab t, double label, ColorScheme scheme, Map<String, Attention> attention) {
    final w = widget;
    final s = t.session;
    final f = t.file;
    final dirty = f != null && ref.watch(editorDocProvider(f).select((d) => d.dirty));
    final title = f != null ? f.path.split('/').last : (w.titles[t.id] ?? s!.label);
    return InputChip(
      selected: t.id == w.active || t.id == w.split,
      showCheckmark: false,
      avatar: FlashingBadge(
        count: attention.containsKey(t.id) ? 1 : 0,
        showCount: false,
        child: Icon(f != null ? Icons.description_outlined : (s!.kind == 'claude' ? Icons.smart_toy_outlined : Icons.terminal), size: 16),
      ),
      // Fixed width so every tab is the same size (lets
      // _revealActive compute offsets without measuring).
      label: SizedBox(
        width: label,
        child: Row(children: [
          Flexible(child: Text(title, overflow: TextOverflow.ellipsis)),
          if (dirty) ...[
            const SizedBox(width: Spacing.xs),
            Container(key: const ValueKey('tab-dirty-dot'), width: 7, height: 7, decoration: BoxDecoration(color: scheme.primary, shape: BoxShape.circle)),
          ],
        ]),
      ),
      side: attention.containsKey(t.id)
          ? BorderSide(color: scheme.error)
          : t.id == w.active
              ? BorderSide(color: scheme.primary)
              : null,
      tooltip: f != null
          ? f.path
          : switch (attention[t.id]) {
              Attention.needsInput => 'Waiting for you',
              Attention.done => 'Finished — waiting for next steps',
              null => title, // shrunk labels cut the title short
            },
      onPressed: () => w.onSelect(t.id),
      onDeleted: () => w.onClose(t.id),
      deleteButtonTooltipMessage: f != null ? 'Close file' : 'Close tab (session keeps running)',
    );
  }

  @override
  Widget build(BuildContext context) {
    final w = widget;
    final tabs = w.tabs;
    final split = w.split;
    final scheme = Theme.of(context).colorScheme;
    final attention = ref.watch(sessionAttentionProvider);
    final entries = _entries();
    final headers = entries.where((e) => e.tab == null).length;
    final shown = entries.length - headers;
    return SizedBox(
      height: w.compact ? 48 : 44,
      child: Row(children: [
        if (w.compact) IconButton(tooltip: 'Projects', icon: const Icon(Icons.menu), onPressed: w.onSidebar),
        Expanded(
          child: LayoutBuilder(builder: (context, box) {
            final fit = shown == 0 ? _maxLabel : (box.maxWidth - 2 * Spacing.xs - headers * _headerW) / shown - _chrome;
            final label = fit.clamp(_minLabel, _maxLabel);
            final overflow = fit < _minLabel;
            return Listener(
              onPointerSignal: _onWheel,
              child: Scrollbar(
                controller: _scroll,
                thumbVisibility: overflow,
                // Drag a tab to move it within its group, a header to move the group; a plain
                // click still selects (the drag only starts past touch slop). No separate handles.
                child: ReorderableListView(
                  scrollController: _scroll,
                  scrollDirection: Axis.horizontal,
                  padding: const EdgeInsets.symmetric(horizontal: Spacing.xs),
                  buildDefaultDragHandles: false,
                  onReorderItem: (from, to) => _onReorder(entries, from, to),
                  children: [
                    for (final (i, e) in entries.indexed)
                      ReorderableDragStartListener(
                        key: ValueKey(e.tab == null ? 'group-${e.key}' : e.tab!.id),
                        index: i,
                        child: Padding(
                          padding: EdgeInsets.symmetric(horizontal: e.tab == null ? Spacing.xs : 2, vertical: e.tab == null ? 0 : 6),
                          child: e.tab == null
                              ? _header(e.key, [for (final t in tabs) if (_key(t) == e.key) t], scheme, attention)
                              : _chip(e.tab!, label, scheme, attention),
                        ),
                      ),
                  ],
                ),
              ),
            );
          }),
        ),
        IconButton(tooltip: 'Open session (Ctrl+K)', icon: const Icon(Icons.search), onPressed: w.onPalette),
        IconButton(
          tooltip: 'Split (Ctrl+\\)',
          isSelected: split != null,
          icon: const Icon(Icons.vertical_split_outlined),
          onPressed: w.compact ? null : w.onSplit,
        ),
        IconButton(
          tooltip: 'Changed files',
          isSelected: w.showChanges,
          icon: const Icon(Icons.difference_outlined),
          onPressed: w.compact ? null : w.onToggleChanges,
        ),
      ]),
    );
  }
}

/// Right pane: the project's git summary plus the active chat's changed files.
class _ChangesPane extends StatefulWidget {
  const _ChangesPane({required this.creds, required this.session});
  final Creds creds;
  final Session session;

  @override
  State<_ChangesPane> createState() => _ChangesPaneState();
}

class _ChangesPaneState extends State<_ChangesPane> with ShownAware {
  late final _dio = dioFor(widget.creds);
  late Future<GitStatus> _git = GitApi(_dio).status(widget.session.projectId);
  int _gen = 0;

  @override
  void onShown() => _git = GitApi(_dio).status(widget.session.projectId); // a build follows

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      ListTile(
        dense: true,
        title: FutureBuilder<GitStatus>(
          future: _git,
          builder: (context, snap) => Text(
            snap.data?.summary ?? (snap.hasError ? 'git status unavailable' : '…'),
            style: theme.textTheme.labelMedium,
            overflow: TextOverflow.ellipsis,
          ),
        ),
        trailing: IconButton(
          tooltip: 'Refresh',
          icon: const Icon(Icons.refresh, size: 18),
          onPressed: () => setState(() {
            _git = GitApi(_dio).status(widget.session.projectId);
            _gen++;
          }),
        ),
      ),
      const Divider(height: 1),
      Expanded(
        child: ChangedFilesList(
          key: ValueKey(_gen),
          api: FileEditsApi(_dio),
          creds: widget.creds,
          session: widget.session,
        ),
      ),
    ]);
  }
}
