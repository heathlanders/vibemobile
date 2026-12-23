import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../../core/errors.dart';
import '../../../core/providers.dart';
import '../../../core/spacing.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../notes/presentation/notes_panel.dart';
import '../../sessions/data/session_api.dart';
import '../../sessions/domain/session.dart';
import '../../sessions/presentation/project_sessions_screen.dart';
import '../../sessions/presentation/session_actions.dart';
import '../../tasks/data/task_api.dart';
import '../../tasks/presentation/project_settings_dialog.dart';
import '../../tasks/presentation/tasks_panel.dart';
import '../../tickets/presentation/discord_admin_screen.dart';
import '../../tickets/presentation/ticket_list_panel.dart';

// Proposal 79 U1: one project menu and one session menu, shared by the desktop Workspace
// sidebar and the phone Home panel. Right-click, long-press and a ⋮ button all open the
// same menu; every item reuses an existing screen or API call.

typedef CreateSession = void Function(Project, String kind, {String? preset, bool worktree});

/// Wraps a row so right-click (secondary tap) and long-press open [menuChildren] at the
/// pointer. [builder] gets the matching ⋮ button to place in the row.
class ActionMenu extends StatefulWidget {
  const ActionMenu({super.key, required this.menuChildren, required this.builder, this.tooltip = 'Actions'});

  final List<Widget> Function() menuChildren;
  final Widget Function(BuildContext context, Widget more) builder;
  final String tooltip;

  @override
  State<ActionMenu> createState() => _ActionMenuState();
}

class _ActionMenuState extends State<ActionMenu> {
  final _controller = MenuController();

  // The items exist only while the menu is open: the sidebar has one menu per project and
  // session, and building them all on every rebuild was most of the cost of a click.
  bool _open = false;
  void _show(Offset at) {
    _controller.open(position: at); // may close a previous showing first, which clears [_open]
    setState(() => _open = true);
  }

  // The key gives the menu's scroll view its own PageStorage slot; without it the menu
  // would restore the enclosing ExpansionTile's bool as a scroll offset.
  @override
  Widget build(BuildContext context) => KeyedSubtree(
        key: const PageStorageKey('menu'),
        child: _anchor(),
      );

  Widget _anchor() => MenuAnchor(
        controller: _controller,
        onClose: () => _open = false,
        menuChildren: _open ? widget.menuChildren() : const [],
        builder: (anchor, _, _) {
          // The ⋮ opens the menu under itself; positions are relative to the anchor.
          final more = Builder(
            builder: (button) => IconButton(
              tooltip: widget.tooltip,
              icon: const Icon(Icons.more_vert, size: 18),
              onPressed: () {
                final b = button.findRenderObject()! as RenderBox;
                final a = anchor.findRenderObject()! as RenderBox;
                _show(b.localToGlobal(Offset(0, b.size.height), ancestor: a));
              },
            ),
          );
          return GestureDetector(
            onSecondaryTapUp: (d) => _show(d.localPosition),
            onLongPressStart: (d) => _show(d.localPosition),
            child: widget.builder(anchor, more),
          );
        },
      );
}

/// The parts of the project menu that land in the host's own UI.
class ProjectMenuHost {
  const ProjectMenuHost({
    required this.creds,
    required this.api,
    required this.presets,
    required this.create,
    required this.overview,
    required this.files,
    required this.changed,
  });

  final Creds creds;
  final SessionApi api;
  final List<AgentPreset> presets;
  final CreateSession create;
  final void Function(Project) overview;
  final void Function(Project) files;

  /// Server state changed (sessions cleared, a template session started): refetch.
  final VoidCallback changed;
}

MenuItemButton _item(String label, IconData icon, VoidCallback onPressed, {Color? color}) => MenuItemButton(
      leadingIcon: Icon(icon, size: 18, color: color),
      onPressed: onPressed,
      child: Text(label, style: color == null ? null : TextStyle(color: color)),
    );

/// Overview, Tasks, Tickets, Notes, Files, Settings, Discord admin, New ▸, Clean up ▸.
/// [context] must outlive the menu (the host's, not the menu's).
List<Widget> projectMenuItems(BuildContext context, Project p, ProjectMenuHost h) {
  final creds = h.creds;
  Future<void> prune(int? days) async {
    if (await pruneStaleSessions(context, h.api, p, olderThanDays: days)) h.changed();
  }

  return [
    _item('Overview', Icons.space_dashboard_outlined, () => h.overview(p)),
    _item('Tasks', Icons.checklist, () => showProjectTasks(context, creds, p)),
    _item('Tickets', Icons.confirmation_number_outlined, () => showProjectTickets(context, creds, p)),
    _item('Notes', Icons.sticky_note_2_outlined, () => showProjectNotes(context, creds, p)),
    _item('Files', Icons.folder_outlined, () => h.files(p)),
    _item('Settings', Icons.tune, () => showProjectSettings(context, TaskApi(dioFor(creds)), p, creds: creds)),
    _item('Discord admin', Icons.forum_outlined,
        () => Navigator.of(context).push(sharedAxisRoute(DiscordAdminScreen(creds: creds, project: p)))),
    const Divider(height: 1),
    SubmenuButton(
      leadingIcon: const Icon(Icons.add, size: 18),
      menuChildren: [
        _item('Claude', Icons.smart_toy_outlined, () => h.create(p, 'claude')),
        _item('Isolated Claude (worktree)', Icons.call_split, () => h.create(p, 'claude', worktree: true)),
        _item('Terminal', Icons.terminal, () => h.create(p, 'terminal')),
        _item('From template…', Icons.description_outlined, () async {
          if (await startFromTemplate(context, creds, p)) h.changed();
        }),
        if (h.presets.isNotEmpty)
          SubmenuButton(
            leadingIcon: const Icon(Icons.rocket_launch_outlined, size: 18),
            menuChildren: [
              for (final a in h.presets) _item(a.label, Icons.rocket_launch_outlined, () => h.create(p, 'terminal', preset: a.id)),
            ],
            child: const Text('Agent CLI'),
          ),
      ],
      child: const Text('New'),
    ),
    SubmenuButton(
      leadingIcon: const Icon(Icons.cleaning_services_outlined, size: 18),
      menuChildren: [
        _item('Older than 7 days', Icons.history, () => prune(7)),
        _item('All stale', Icons.delete_sweep_outlined, () => prune(null)),
      ],
      child: const Text('Clean up old sessions'),
    ),
  ];
}

/// Open, [extra] (host-only items), Rename, Edit tags, Copy session ID, Stop, Delete.
/// [onChanged] runs after a rename, retag, stop or delete; [onDeleted] after a delete.
List<Widget> sessionMenuItems(
  BuildContext context,
  Session s, {
  required SessionApi api,
  required void Function(Session) onOpen,
  required VoidCallback onChanged,
  void Function(Session)? onDeleted,
  List<Widget> extra = const [],
}) {
  void snack(String msg) {
    if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
  }

  return [
    _item('Open', Icons.open_in_new, () => onOpen(s)),
    ...extra,
    _item('Rename', Icons.edit_outlined, () async {
      if (await renameSession(context, api, s)) onChanged();
    }),
    _item('Edit tags', Icons.label_outline, () async {
      if (await editSessionTags(context, api, s)) onChanged();
    }),
    _item('Copy session ID', Icons.copy_outlined, () async {
      await Clipboard.setData(ClipboardData(text: s.id));
      snack('Session ID copied');
    }),
    const Divider(height: 1),
    // Ends the engine but keeps the session: it moves to Archived, and opening it revives it.
    MenuItemButton(
      leadingIcon: const Icon(Icons.stop_circle_outlined, size: 18),
      onPressed: s.isLive
          ? () async {
              try {
                await api.stop(s.id);
                onChanged();
              } catch (e) {
                snack(friendlyError(e));
              }
            }
          : null,
      child: const Text('Stop'),
    ),
    _item('Delete', Icons.delete_outline, () async {
      if (await killSession(context, api, s)) {
        onDeleted?.call(s);
        onChanged();
      }
    }, color: Theme.of(context).colorScheme.error),
  ];
}

/// A project's live sessions as rows, the rest (dead/stale but resumable) in a collapsed,
/// searchable "Archived sessions" folder. [sessions] are openable, newest first.
class LiveAndArchivedSessions extends StatelessWidget {
  const LiveAndArchivedSessions({super.key, required this.projectId, required this.sessions, required this.tile, this.indent = Spacing.xl});

  final String projectId;
  final List<Session> sessions;
  final Widget Function(Session) tile;
  final double indent;

  @override
  Widget build(BuildContext context) {
    final archived = [for (final s in sessions) if (!s.isLive) s];
    return Column(children: [
      for (final s in sessions)
        if (s.isLive) tile(s),
      if (archived.isNotEmpty)
        // Collapsed ExpansionTile doesn't build its children, so the
        // search + list only exist once the folder is opened.
        ExpansionTile(
          key: PageStorageKey('$projectId/archived'),
          dense: true,
          leading: const Icon(Icons.inventory_2_outlined, size: 16),
          tilePadding: EdgeInsets.only(left: indent, right: Spacing.sm),
          title: Text('Archived sessions (${archived.length})'),
          // Own storage keys: the tile's PageStorageKey holds a bool that the
          // nested scrollables would otherwise try to restore as an offset.
          children: [_ArchivedSessions(key: PageStorageKey('$projectId/archived/body'), sessions: archived, tile: tile, indent: indent)],
        ),
    ]);
  }
}

/// The opened "Archived sessions" folder: a title filter over a lazily built
/// list, so hundreds of old sessions cost only the rows on screen.
class _ArchivedSessions extends StatefulWidget {
  const _ArchivedSessions({super.key, required this.sessions, required this.tile, required this.indent});

  final List<Session> sessions; // newest first
  final Widget Function(Session) tile;
  final double indent;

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
        padding: EdgeInsets.only(left: widget.indent, right: Spacing.sm, bottom: Spacing.xs),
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
