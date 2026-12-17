import 'dart:async';
import 'dart:io';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/providers.dart';
import '../../../core/session_attention.dart';
import '../../../core/spacing.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../chat/data/file_edits_api.dart';
import '../../chat/presentation/changed_files_sheet.dart';
import '../../chat/presentation/chat_screen.dart';
import '../../dashboard/presentation/desktop_shell.dart';
import '../../notes/presentation/notes_panel.dart';
import '../../tickets/presentation/ticket_list_panel.dart';
import '../../chat/presentation/file_browser_screen.dart';
import '../../editor/presentation/code_editor_screen.dart';
import '../../editor/presentation/editor_controller.dart';
import '../../editor/presentation/editor_opener.dart';
import '../../editor/window/editor_launcher.dart';
import '../../files/data/project_files_api.dart';
import '../../projects/data/git_api.dart';
import '../../sessions/data/session_api.dart';
import '../../sessions/domain/session.dart';
import '../../sessions/presentation/model_picker.dart';
import '../../sessions/presentation/session_actions.dart';
import '../../tasks/data/task_api.dart';
import '../../tasks/presentation/project_settings_dialog.dart';
import '../../tasks/presentation/tasks_panel.dart';
import '../../tickets/presentation/discord_admin_screen.dart';
import '../../terminal/presentation/terminal_screen.dart';
import '../data/workspace_prefs.dart';
import '../domain/work_tab.dart';
import 'command_palette.dart';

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
  const WorkspaceScreen({super.key, required this.creds});
  final Creds creds;

  /// Open tabs cap — each one holds a live socket.
  static const maxTabs = 8;

  @override
  State<WorkspaceScreen> createState() => _WorkspaceScreenState();
}

class _WorkspaceScreenState extends State<WorkspaceScreen> {
  late final SessionApi _api = SessionApi(dioFor(widget.creds));
  late Future<List<Project>> _projects = _api.projects();
  late Future<List<AgentPreset>> _presets = _api.presets().catchError((_) => <AgentPreset>[]);

  final _tabs = <WorkTab>[];
  final _keys = <String, GlobalKey>{};
  final _titles = <String, String>{}; // live display titles from open chats (ADR 0009)
  String? _active;
  String? _split; // second visible tab, right pane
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
    DesktopNav.openInWorkspace = (s) {
      if (mounted) _open(s);
    };
    _restore();
  }

  @override
  void dispose() {
    DesktopNav.openInWorkspace = null;
    _poll.cancel();
    _lifecycle.dispose();
    super.dispose();
  }

  void _refreshSidebar() => setState(() {
        _projects = _api.projects();
        _presets = _api.presets().catchError((_) => <AgentPreset>[]);
        _sidebarGen++;
      });

  Future<void> _restore() async {
    try {
      final (ids, active) = await WorkspacePrefs.load();
      if (ids.isEmpty) return;
      final byId = {for (final s in await _api.allSessions()) s.id: s};
      if (!mounted) return;
      setState(() {
        for (final id in ids) {
          if (_tabs.length >= WorkspaceScreen.maxTabs) break;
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
      });
      _persist();
    } catch (_) {/* offline at launch — start with no tabs */}
  }

  void _add(WorkTab t) {
    _tabs.add(t);
    _keys[t.id] = GlobalKey();
  }

  void _persist() => WorkspacePrefs.save([for (final t in _tabs) t.id], _active);

  WorkTab? _tab(String? id) => id == null ? null : _tabs.where((t) => t.id == id).firstOrNull;

  void _open(Session s) {
    _scaffoldKey.currentState?.closeDrawer();
    if (_tab(s.id) == null) {
      if (_tabs.length >= WorkspaceScreen.maxTabs) {
        _snack('Close a tab first (max ${WorkspaceScreen.maxTabs}).');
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
      if (_tabs.length >= WorkspaceScreen.maxTabs) {
        _snack('Close a tab first (max ${WorkspaceScreen.maxTabs}).');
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
      _titles.remove(id);
      if (_split == id) _split = null;
      if (_active == id) {
        _active = _split ?? (_tabs.isEmpty ? null : _tabs[i.clamp(0, _tabs.length - 1)].id);
        if (_split == _active) _split = null;
      }
      _sidebarGen++;
    });
    _persist();
  }

  /// Open [s] in the right pane (a new split), keeping the current left pane.
  void _openSplit(Session s) {
    if (_active == null || _active == s.id) return _open(s);
    if (_tab(s.id) == null) {
      if (_tabs.length >= WorkspaceScreen.maxTabs) {
        _snack('Close a tab first (max ${WorkspaceScreen.maxTabs}).');
        return;
      }
      _add(WorkTab.session(s));
    }
    setState(() => _split = s.id);
    _persist();
  }

  /// Sidebar right-click on a session tile.
  Future<void> _sessionMenu(Session s, Offset at) async {
    final overlay = Overlay.of(context).context.findRenderObject() as RenderBox;
    final isOpen = _tab(s.id) != null;
    final action = await showMenu<String>(
      context: context,
      position: RelativeRect.fromRect(at & const Size(1, 1), Offset.zero & overlay.size),
      items: [
        const PopupMenuItem(value: 'split', child: Text('Open in new split')),
        if (isOpen) const PopupMenuItem(value: 'close', child: Text('Close tab')),
        const PopupMenuItem(value: 'rename', child: Text('Rename')),
        const PopupMenuItem(value: 'tags', child: Text('Edit tags')),
        const PopupMenuItem(value: 'copy', child: Text('Copy session ID')),
        const PopupMenuDivider(),
        PopupMenuItem(
          value: 'kill',
          child: Text('Kill session', style: TextStyle(color: Theme.of(context).colorScheme.error)),
        ),
      ],
    );
    if (!mounted) return;
    switch (action) {
      case 'split':
        _openSplit(s);
      case 'close':
        _requestClose(s.id);
      case 'rename':
        if (await renameSession(context, _api, s)) setState(() => _sidebarGen++);
      case 'tags':
        if (await editSessionTags(context, _api, s)) setState(() => _sidebarGen++);
      case 'copy':
        await Clipboard.setData(ClipboardData(text: s.id));
        _snack('Session ID copied');
      case 'kill':
        if (await killSession(context, _api, s)) {
          _closeTab(s.id); // no-op if it wasn't open
          if (mounted) setState(() => _sidebarGen++);
        }
    }
  }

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

  /// Opens a project's existing screens from its sidebar header (proposal 79 U1).
  void _projectAction(Project p, _ProjectAction a) {
    final creds = widget.creds;
    switch (a) {
      case _ProjectAction.tasks:
        showProjectTasks(context, creds, p);
      case _ProjectAction.settings:
        showProjectSettings(context, TaskApi(dioFor(creds)), p, creds: creds);
      case _ProjectAction.notes:
        showProjectNotes(context, creds, p);
      case _ProjectAction.tickets:
        showProjectTickets(context, creds, p);
      case _ProjectAction.discord:
        Navigator.of(context).push(sharedAxisRoute(DiscordAdminScreen(creds: creds, project: p)));
    }
  }

  Future<void> _palette() async {
    final s = await showCommandPalette(context, widget.creds);
    if (s != null && mounted) _open(s);
  }

  void _snack(String msg) {
    if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
  }

  void _retitle(String id, String title) {
    if (mounted && _titles[id] != title) setState(() => _titles[id] = title);
  }

  Widget _page(WorkTab t) {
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
    return Stack(fit: StackFit.expand, children: [
      Row(children: [
        for (final (i, t) in visible.indexed) ...[
          if (i > 0) const VerticalDivider(width: 1),
          Expanded(child: _page(t)),
        ],
      ]),
      for (final t in _tabs)
        if (!visible.contains(t)) Visibility(visible: false, maintainState: true, child: _page(t)),
    ]);
  }

  @override
  Widget build(BuildContext context) {
    final active = _tab(_active);
    final compact = _compact;
    final sidebar = _Sidebar(
      projects: _projects,
      presets: _presets,
      api: _api,
      generation: _sidebarGen,
      openIds: {for (final t in _tabs) t.id},
      onOpen: _open,
      onMenu: _sessionMenu,
      onCreate: _create,
      onNotes: (p) => showProjectNotes(context, widget.creds, p),
      onTickets: (p) => showProjectTickets(context, widget.creds, p),
      onFiles: (p) => openProjectFiles(context, widget.creds, p, onOpenFile: (api, path) {
        Navigator.of(context).pop(); // the browser; the file opens as a tab behind it
        _openFile(api, path);
      }),
      onAction: _projectAction,
      onRefresh: _refreshSidebar,
    );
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
                child: _ChangesPane(key: ValueKey(active!.id), creds: widget.creds, session: active.session!),
              ),
            ],
          ]),
        ),
      ),
    );
  }
}

typedef CreateSession = void Function(Project, String kind, {String? preset, bool worktree});
typedef SessionMenu = void Function(Session, Offset globalPosition);

enum _ProjectAction {
  tasks('Tasks', Icons.checklist),
  settings('Settings', Icons.tune),
  notes('Notes', Icons.sticky_note_2_outlined),
  tickets('Tickets', Icons.confirmation_number_outlined),
  discord('Discord admin', Icons.forum_outlined);

  const _ProjectAction(this.label, this.icon);
  final String label;
  final IconData icon;
}

class _Sidebar extends StatelessWidget {
  const _Sidebar({
    required this.projects,
    required this.presets,
    required this.api,
    required this.generation,
    required this.openIds,
    required this.onOpen,
    required this.onMenu,
    required this.onCreate,
    required this.onNotes,
    required this.onTickets,
    required this.onFiles,
    required this.onAction,
    required this.onRefresh,
  });

  final Future<List<Project>> projects;
  final Future<List<AgentPreset>> presets;
  final SessionApi api;
  final int generation;
  final Set<String> openIds;
  final void Function(Session) onOpen;
  final SessionMenu onMenu;
  final CreateSession onCreate;
  final void Function(Project) onNotes;
  final void Function(Project) onTickets;
  final void Function(Project) onFiles;
  final void Function(Project, _ProjectAction) onAction;
  final VoidCallback onRefresh;

  @override
  Widget build(BuildContext context) {
    return Column(children: [
      ListTile(
        dense: true,
        title: Text('Projects', style: Theme.of(context).textTheme.titleSmall),
        trailing: IconButton(tooltip: 'Refresh', icon: const Icon(Icons.refresh, size: 18), onPressed: onRefresh),
      ),
      Expanded(
        child: FutureBuilder<List<Project>>(
          future: projects,
          builder: (context, snap) {
            if (snap.hasError) return ErrorBody(message: '${snap.error}');
            if (!snap.hasData) return const SkeletonList(rows: 5);
            return ListView(children: [
              for (final p in snap.data!)
                ExpansionTile(
                  key: PageStorageKey(p.id),
                  dense: true,
                  leading: const Icon(Icons.folder_outlined, size: 18),
                  title: Text(p.label, overflow: TextOverflow.ellipsis),
                  subtitle: p.gitBranch == null ? null : Text(p.gitBranch!, overflow: TextOverflow.ellipsis),
                  trailing: PopupMenuButton<_ProjectAction>(
                    tooltip: 'Project actions',
                    icon: const Icon(Icons.more_vert, size: 18),
                    onSelected: (a) => onAction(p, a),
                    itemBuilder: (_) => [
                      for (final a in _ProjectAction.values)
                        PopupMenuItem(value: a, child: ListTile(dense: true, leading: Icon(a.icon, size: 18), title: Text(a.label))),
                    ],
                  ),
                  children: [
                    _ProjectSessions(
                      key: ValueKey(p.id),
                      generation: generation,
                      project: p,
                      api: api,
                      presets: presets,
                      openIds: openIds,
                      onOpen: onOpen,
                      onMenu: onMenu,
                      onCreate: onCreate,
                      onNotes: onNotes,
                      onTickets: onTickets,
                      onFiles: onFiles,
                    ),
                  ],
                ),
            ]);
          },
        ),
      ),
    ]);
  }
}

/// A project's live sessions, the rest (dead/stale but resumable) in a
/// collapsed, searchable "Archived sessions" folder (proposal 79 U1), plus
/// new-session buttons.
/// Fetched when the tile is first expanded; refetched when [generation] changes,
/// keeping the old list on screen meanwhile (no spinner flash on each poll).
class _ProjectSessions extends StatefulWidget {
  const _ProjectSessions({
    super.key,
    required this.generation,
    required this.project,
    required this.api,
    required this.presets,
    required this.openIds,
    required this.onOpen,
    required this.onMenu,
    required this.onCreate,
    required this.onNotes,
    required this.onTickets,
    required this.onFiles,
  });

  final int generation;
  final Project project;
  final SessionApi api;
  final Future<List<AgentPreset>> presets;
  final Set<String> openIds;
  final void Function(Session) onOpen;
  final SessionMenu onMenu;
  final CreateSession onCreate;
  final void Function(Project) onNotes;
  final void Function(Project) onTickets;
  final void Function(Project) onFiles;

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
        Widget tile(Session s) => GestureDetector(
              onSecondaryTapUp: (d) => widget.onMenu(s, d.globalPosition),
              child: ListTile(
                dense: true,
                contentPadding: const EdgeInsets.only(left: Spacing.xl, right: Spacing.sm),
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
                onTap: () => widget.onOpen(s),
              ),
            );
        final all = snap.data!;
        final archived = [for (final s in all) if (!s.isLive) s];
        return Column(children: [
          for (final s in all)
            if (s.isLive) tile(s),
          if (archived.isNotEmpty)
            // Collapsed ExpansionTile doesn't build its children, so the
            // search + list only exist once the folder is opened.
            ExpansionTile(
              key: PageStorageKey('${widget.project.id}/archived'),
              dense: true,
              leading: const Icon(Icons.inventory_2_outlined, size: 16),
              tilePadding: const EdgeInsets.only(left: Spacing.xl, right: Spacing.sm),
              title: Text('Archived sessions (${archived.length})'),
              // Own storage keys: the tile's PageStorageKey holds a bool that the
              // nested scrollables would otherwise try to restore as an offset.
              children: [_ArchivedSessions(key: PageStorageKey('${widget.project.id}/archived/body'), sessions: archived, tile: tile)],
            ),
          OverflowBar(alignment: MainAxisAlignment.start, children: [
            TextButton.icon(
              icon: const Icon(Icons.add, size: 16),
              label: const Text('Chat'),
              onPressed: () => widget.onCreate(widget.project, 'claude'),
            ),
            TextButton.icon(
              icon: const Icon(Icons.call_split, size: 16),
              label: const Text('Isolated chat'),
              onPressed: () => widget.onCreate(widget.project, 'claude', worktree: true),
            ),
            TextButton.icon(
              icon: const Icon(Icons.add, size: 16),
              label: const Text('Terminal'),
              onPressed: () => widget.onCreate(widget.project, 'terminal'),
            ),
            TextButton.icon(
              icon: const Icon(Icons.sticky_note_2_outlined, size: 16),
              label: const Text('Notes'),
              onPressed: () => widget.onNotes(widget.project),
            ),
            TextButton.icon(
              icon: const Icon(Icons.confirmation_number_outlined, size: 16),
              label: const Text('Tickets'),
              onPressed: () => widget.onTickets(widget.project),
            ),
            TextButton.icon(
              icon: const Icon(Icons.folder_outlined, size: 16),
              label: const Text('Files'),
              onPressed: () => widget.onFiles(widget.project),
            ),
            FutureBuilder<List<AgentPreset>>(
              future: widget.presets,
              builder: (context, snap) {
                final presets = snap.data ?? const <AgentPreset>[];
                if (presets.isEmpty) return const SizedBox.shrink();
                return PopupMenuButton<AgentPreset>(
                  tooltip: 'Start an agent CLI',
                  onSelected: (p) => widget.onCreate(widget.project, 'terminal', preset: p.id),
                  itemBuilder: (_) => [for (final p in presets) PopupMenuItem(value: p, child: Text(p.label))],
                  child: const Padding(
                    padding: EdgeInsets.symmetric(horizontal: Spacing.sm, vertical: Spacing.sm),
                    child: Row(mainAxisSize: MainAxisSize.min, children: [
                      Icon(Icons.add, size: 16),
                      SizedBox(width: Spacing.xs),
                      Text('Agent'),
                    ]),
                  ),
                );
              },
            ),
          ]),
        ]);
      },
    );
  }
}

/// The opened "Archived sessions" folder: a title filter over a lazily built
/// list, so hundreds of old sessions cost only the rows on screen.
class _ArchivedSessions extends StatefulWidget {
  const _ArchivedSessions({super.key, required this.sessions, required this.tile});

  final List<Session> sessions; // newest first
  final Widget Function(Session) tile;

  @override
  State<_ArchivedSessions> createState() => _ArchivedSessionsState();
}

class _ArchivedSessionsState extends State<_ArchivedSessions> {
  Timer? _debounce;
  String _query = '';

  @override
  void dispose() {
    _debounce?.cancel();
    super.dispose();
  }

  void _onChanged(String q) {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 150), () {
      if (mounted) setState(() => _query = q.trim().toLowerCase());
    });
  }

  @override
  Widget build(BuildContext context) {
    final shown = _query.isEmpty
        ? widget.sessions
        : [for (final s in widget.sessions) if (s.label.toLowerCase().contains(_query)) s];
    return Column(children: [
      Padding(
        padding: const EdgeInsets.only(left: Spacing.xl, right: Spacing.sm, bottom: Spacing.xs),
        child: TextField(
          onChanged: _onChanged,
          decoration: const InputDecoration(
            isDense: true,
            prefixIcon: Icon(Icons.search, size: 18),
            hintText: 'Search archived',
          ),
        ),
      ),
      if (shown.isEmpty)
        const Padding(padding: EdgeInsets.all(Spacing.sm), child: Text('No matches'))
      else
        // Bounded height inside the sidebar's scroll view; the shrink-wrapping
        // viewport still builds only the rows that fit.
        ConstrainedBox(
          constraints: const BoxConstraints(maxHeight: 360),
          child: ListView.builder(
            key: const PageStorageKey('list'),
            shrinkWrap: true,
            itemCount: shown.length,
            itemBuilder: (_, i) => widget.tile(shown[i]),
          ),
        ),
    ]);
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
    required this.onSelect,
    required this.onClose,
    required this.onReorder,
    required this.onSplit,
    required this.onPalette,
    required this.onSidebar,
    required this.onToggleChanges,
  });

  final List<WorkTab> tabs;
  final Map<String, String> titles; // live title by session id; beats the stale Session.title
  final String? active;
  final String? split;
  final bool showChanges;
  final bool compact; // split + changes disabled, sidebar button shown
  final void Function(String) onSelect;
  final void Function(String) onClose;
  final void Function(int from, int to) onReorder;
  final VoidCallback onSplit;
  final VoidCallback onPalette;
  final VoidCallback onSidebar;
  final VoidCallback onToggleChanges;

  @override
  ConsumerState<_TabStrip> createState() => _TabStripState();
}

/// Tabs shrink to fit (label down to [_minLabel]); past that the strip
/// scrolls — mouse wheel, scrollbar — and keeps the active tab in view.
class _TabStripState extends ConsumerState<_TabStrip> {
  static const _maxLabel = 160.0;
  static const _minLabel = 40.0;
  static const _chrome = 76.0; // avatar + close icon + chip padding + outer padding, per tab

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

  /// Scrolls the active tab into view. Every tab has the same width, so its
  /// extent is the content length split evenly.
  void _revealActive() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final i = widget.tabs.indexWhere((t) => t.id == widget.active);
      if (!mounted || !_scroll.hasClients || i < 0) return;
      final p = _scroll.position;
      final extent = (p.maxScrollExtent + p.viewportDimension - 2 * Spacing.xs) / widget.tabs.length;
      final start = Spacing.xs + i * extent;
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
    return SizedBox(
      height: 44,
      child: Row(children: [
        if (w.compact) IconButton(tooltip: 'Projects', icon: const Icon(Icons.menu), onPressed: w.onSidebar),
        Expanded(
          child: LayoutBuilder(builder: (context, box) {
            final fit = tabs.isEmpty ? _maxLabel : (box.maxWidth - 2 * Spacing.xs) / tabs.length - _chrome;
            final label = fit.clamp(_minLabel, _maxLabel);
            final overflow = fit < _minLabel;
            return Listener(
              onPointerSignal: _onWheel,
              child: Scrollbar(
                controller: _scroll,
                thumbVisibility: overflow,
                // Drag a tab to move it; a plain click still selects (the drag only
                // starts past touch slop). No separate handles — browser-style.
                child: ReorderableListView(
                  scrollController: _scroll,
                  scrollDirection: Axis.horizontal,
                  padding: const EdgeInsets.symmetric(horizontal: Spacing.xs),
                  buildDefaultDragHandles: false,
                  onReorderItem: w.onReorder,
                  children: [
                    for (final (i, t) in tabs.indexed)
                      ReorderableDragStartListener(
                        key: ValueKey(t.id),
                        index: i,
                        child: Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 2, vertical: 6),
                          child: _chip(t, label, scheme, attention),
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
  const _ChangesPane({super.key, required this.creds, required this.session});
  final Creds creds;
  final Session session;

  @override
  State<_ChangesPane> createState() => _ChangesPaneState();
}

class _ChangesPaneState extends State<_ChangesPane> {
  late final _dio = dioFor(widget.creds);
  late Future<GitStatus> _git = GitApi(_dio).status(widget.session.projectId);
  int _gen = 0;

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
