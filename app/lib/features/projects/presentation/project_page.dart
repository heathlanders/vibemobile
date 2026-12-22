import 'package:flutter/material.dart';

import '../../../core/providers.dart';
import '../../../core/spacing.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../inbox/data/inbox_api.dart';
import '../../notes/presentation/notes_panel.dart';
import '../../runs/data/runs_api.dart';
import '../../runs/domain/run.dart';
import '../../runs/presentation/run_detail_screen.dart';
import '../../sessions/data/session_api.dart';
import '../../sessions/domain/session.dart';
import '../../sessions/presentation/project_sessions_screen.dart';
import '../../tasks/data/task_api.dart';
import '../../tasks/presentation/project_settings_dialog.dart';
import '../../tasks/presentation/tasks_panel.dart';
import '../../tickets/data/ticket_api.dart';
import '../../tickets/domain/ticket.dart';
import '../../tickets/presentation/discord_admin_screen.dart';
import '../../tickets/presentation/ticket_detail_screen.dart';
import '../../tickets/presentation/ticket_list_panel.dart';
import '../domain/project_overview.dart';

/// Push the Project page for [project]. The Inbox project chip and the Projects list call
/// this; the host passes how a session opens and where the archived sessions live.
Future<void> openProjectPage(
  BuildContext context,
  Creds creds,
  Project project, {
  void Function(Session)? onOpenSession,
  void Function(Project)? onOpenArchivedSessions,
}) =>
    Navigator.of(context).push(sharedAxisRoute(ProjectPage(
      creds: creds,
      project: project,
      onOpenSession: onOpenSession,
      onOpenArchivedSessions: onOpenArchivedSessions,
    )));

/// One project at a glance (proposal 79 U1b(d)): open Needs-you count, tickets by state,
/// active runs and live sessions, last activity, and links to Tasks, Notes, Settings and
/// Discord admin. Two columns from [wideBreakpoint] up, one below.
class ProjectPage extends StatefulWidget {
  const ProjectPage({
    super.key,
    required this.creds,
    required this.project,
    this.onOpenSession,
    this.onOpenArchivedSessions,
    this.inboxApi,
    this.ticketApi,
    this.runsApi,
    this.sessionApi,
  });

  static const double wideBreakpoint = 720;

  final Creds creds;
  final Project project;

  /// Open a live session; null opens the project's session list.
  final void Function(Session)? onOpenSession;

  /// Open the non-live sessions (the Workspace "Archived sessions" folder); null opens the
  /// project's session list.
  final void Function(Project)? onOpenArchivedSessions;

  /// Tests inject fakes; the app builds each from [creds].
  final InboxApi? inboxApi;
  final TicketApi? ticketApi;
  final RunsApi? runsApi;
  final SessionApi? sessionApi;

  @override
  State<ProjectPage> createState() => _ProjectPageState();
}

class _ProjectPageState extends State<ProjectPage> {
  late final _inbox = widget.inboxApi ?? InboxApi(dioFor(widget.creds));
  late final _tickets = widget.ticketApi ?? TicketApi(dioFor(widget.creds));
  late final _runs = widget.runsApi ?? RunsApi(dioFor(widget.creds));
  late final _sessions = widget.sessionApi ?? SessionApi(dioFor(widget.creds));
  late Future<ProjectOverview> _future = _load();

  /// Each source loads on its own: one failing blanks only its part of the page.
  Future<ProjectOverview> _load() async {
    Future<T?> soft<T>(Future<T> f) => f.then<T?>((v) => v).catchError((Object _) => null);
    final id = widget.project.id;
    final inbox = soft(_inbox.listOpen());
    final tickets = soft(_tickets.list(id));
    final runs = soft(_runs.list(projectId: id));
    final sessions = soft(_sessions.sessions(id));
    return ProjectOverview(
      project: widget.project,
      inbox: await inbox,
      tickets: await tickets,
      runs: await runs,
      sessions: await sessions,
    );
  }

  void _reload() => setState(() {
        _future = _load();
      });

  Future<void> _openState(String state) async {
    await Navigator.of(context).push(sharedAxisRoute(
      ProjectTicketsByStateScreen(creds: widget.creds, project: widget.project, state: state, api: widget.ticketApi),
    ));
    if (mounted) _reload();
  }

  void _openSessionList() =>
      Navigator.of(context).push(sharedAxisRoute(ProjectSessionsScreen(creds: widget.creds, project: widget.project)));

  void _openArchived() {
    final open = widget.onOpenArchivedSessions;
    if (open != null) return open(widget.project);
    _openSessionList();
  }

  void _openSession(Session s) {
    final open = widget.onOpenSession;
    if (open != null) return open(s);
    _openSessionList();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(widget.project.label, overflow: TextOverflow.ellipsis)),
      body: RefreshIndicator(
        onRefresh: () async => _reload(),
        child: FutureBuilder<ProjectOverview>(
          future: _future,
          builder: (context, snap) {
            if (snap.connectionState == ConnectionState.waiting) return const SkeletonList();
            if (snap.hasError) return ErrorBody(message: '${snap.error}'.replaceFirst('Exception: ', ''));
            final o = snap.data!;
            final tickets = _TicketsSection(overview: o, onState: _openState);
            final work = _WorkSection(
              overview: o,
              onRun: (r) => Navigator.of(context).push(sharedAxisRoute(RunDetailScreen(creds: widget.creds, runId: r.id))),
              onSession: _openSession,
              onArchived: _openArchived,
            );
            return LayoutBuilder(
              builder: (context, box) => ListView(
                padding: const EdgeInsets.only(bottom: Spacing.lg),
                children: [
                  _Header(overview: o),
                  const Divider(height: 1),
                  if (box.maxWidth >= ProjectPage.wideBreakpoint)
                    IntrinsicHeight(
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [Expanded(child: tickets), const VerticalDivider(width: 1), Expanded(child: work)],
                      ),
                    )
                  else ...[tickets, const Divider(height: 1), work],
                  const Divider(height: 1),
                  _Links(creds: widget.creds, project: widget.project),
                ],
              ),
            );
          },
        ),
      ),
    );
  }
}

String _n(int? v) => v == null ? '—' : '$v';

class _Header extends StatelessWidget {
  const _Header({required this.overview});
  final ProjectOverview overview;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final o = overview;
    final age = relativeAge(o.lastActivity);
    return Padding(
      padding: const EdgeInsets.all(Spacing.lg),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(age.isEmpty ? 'No activity yet' : 'Last activity $age', style: theme.textTheme.bodySmall),
          const SizedBox(height: Spacing.sm),
          // One status pill: Needs you, when something waits on the owner. The run and session
          // counts (and a quiet "Needs you 0") are plain text beside it (proposal 84 L4).
          Wrap(
            spacing: Spacing.sm,
            runSpacing: Spacing.xs,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              if ((o.needsYou ?? 0) > 0)
                Chip(key: const Key('project-needs-you'), avatar: const Icon(Icons.priority_high, size: 18), label: Text('Needs you ${_n(o.needsYou)}'))
              else
                Text('Needs you ${_n(o.needsYou)}', key: const Key('project-needs-you'), style: theme.textTheme.bodySmall),
              Text('Runs ${_n(o.activeRuns?.length)} active', key: const Key('project-runs'), style: theme.textTheme.bodySmall),
              Text('Sessions ${_n(o.liveSessions?.length)} live', key: const Key('project-sessions'), style: theme.textTheme.bodySmall),
            ],
          ),
        ],
      ),
    );
  }
}

class _SectionTitle extends StatelessWidget {
  const _SectionTitle(this.text);
  final String text;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.fromLTRB(Spacing.lg, Spacing.md, Spacing.lg, Spacing.xs),
        child: Text(text, style: Theme.of(context).textTheme.labelLarge),
      );
}

class _TicketsSection extends StatelessWidget {
  const _TicketsSection({required this.overview, required this.onState});
  final ProjectOverview overview;
  final void Function(String state) onState;

  @override
  Widget build(BuildContext context) {
    final by = overview.ticketsByState;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const _SectionTitle('Tickets'),
        if (overview.tickets == null)
          const ListTile(title: Text("Couldn't load tickets"))
        else if (by.isEmpty)
          const ListTile(title: Text('No open tickets'))
        else
          for (final e in by.entries)
            ListTile(
              key: Key('ticket-state-${e.key}'),
              title: Text(ticketStateLabel(e.key)),
              trailing: Row(mainAxisSize: MainAxisSize.min, children: [Text('${e.value}'), const Icon(Icons.chevron_right)]),
              onTap: () => onState(e.key),
            ),
      ],
    );
  }
}

class _WorkSection extends StatelessWidget {
  const _WorkSection({required this.overview, required this.onRun, required this.onSession, required this.onArchived});
  final ProjectOverview overview;
  final void Function(RunSummary) onRun;
  final void Function(Session) onSession;
  final VoidCallback onArchived;

  @override
  Widget build(BuildContext context) {
    final o = overview;
    final runs = o.activeRuns ?? const <RunSummary>[];
    final live = o.liveSessions ?? const <Session>[];
    final green = Theme.of(context).colorScheme.primary;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const _SectionTitle('Runs / sessions'),
        if (o.activeRuns == null) const ListTile(title: Text("Couldn't load runs")),
        if (o.liveSessions == null) const ListTile(title: Text("Couldn't load sessions")),
        if (o.activeRuns != null && o.liveSessions != null && runs.isEmpty && live.isEmpty)
          const ListTile(title: Text('Nothing running')),
        for (final r in runs)
          ListTile(
            key: Key('project-run-${r.id}'),
            leading: Icon(Icons.account_tree_outlined, color: green),
            title: Text(r.title.isEmpty ? 'Run' : r.title, overflow: TextOverflow.ellipsis),
            subtitle: Text('run · ${r.state}'),
            trailing: Text(relativeAge(DateTime.tryParse(r.updatedAt ?? ''))),
            onTap: () => onRun(r),
          ),
        for (final s in live)
          ListTile(
            key: Key('project-session-${s.id}'),
            leading: Icon(Icons.circle, size: 12, color: green, semanticLabel: 'Live'),
            title: Text(s.label, overflow: TextOverflow.ellipsis),
            subtitle: Text([s.kind, ?s.externalStatus].join(' · ')),
            trailing: Text(relativeAge(DateTime.tryParse(s.createdAt))),
            onTap: () => onSession(s),
          ),
        if ((o.oldSessions ?? 0) > 0)
          ListTile(
            key: const Key('project-old-sessions'),
            leading: const Icon(Icons.inventory_2_outlined),
            title: Text('Old sessions (${o.oldSessions})'),
            trailing: const Icon(Icons.chevron_right),
            onTap: onArchived,
          ),
      ],
    );
  }
}

class _Links extends StatelessWidget {
  const _Links({required this.creds, required this.project});
  final Creds creds;
  final Project project;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.symmetric(horizontal: Spacing.sm, vertical: Spacing.xs),
        child: Wrap(
          spacing: Spacing.xs,
          children: [
            TextButton.icon(icon: const Icon(Icons.checklist, size: 18), label: const Text('Tasks'), onPressed: () => showProjectTasks(context, creds, project)),
            TextButton.icon(icon: const Icon(Icons.sticky_note_2_outlined, size: 18), label: const Text('Notes'), onPressed: () => showProjectNotes(context, creds, project)),
            TextButton.icon(
              icon: const Icon(Icons.settings_outlined, size: 18),
              label: const Text('Settings (test command)'),
              onPressed: () => showProjectSettings(context, TaskApi(dioFor(creds)), project, creds: creds),
            ),
            TextButton.icon(
              icon: const Icon(Icons.forum_outlined, size: 18),
              label: const Text('Discord admin'),
              onPressed: () => Navigator.of(context).push(sharedAxisRoute(DiscordAdminScreen(creds: creds, project: project))),
            ),
          ],
        ),
      );
}

/// A project's tickets in one [state], newest change first; tap opens the ticket.
class ProjectTicketsByStateScreen extends StatefulWidget {
  const ProjectTicketsByStateScreen({super.key, required this.creds, required this.project, required this.state, this.api});
  final Creds creds;
  final Project project;
  final String state;

  /// Tests inject a fake; the app builds one from [creds].
  final TicketApi? api;

  @override
  State<ProjectTicketsByStateScreen> createState() => _ProjectTicketsByStateScreenState();
}

class _ProjectTicketsByStateScreenState extends State<ProjectTicketsByStateScreen> {
  late final TicketApi _api = widget.api ?? TicketApi(dioFor(widget.creds));
  late Future<List<TicketRow>> _future = _load();

  Future<List<TicketRow>> _load() async {
    final rows = await _api.list(widget.project.id, includeRejected: widget.state == 'rejected');
    return rows.where((t) => t.state == widget.state).toList()..sort((a, b) => b.updatedAt.compareTo(a.updatedAt));
  }

  Future<void> _open(TicketRow t) async {
    await Navigator.of(context).push(sharedAxisRoute(TicketDetailScreen(creds: widget.creds, ticketId: t.id, api: widget.api)));
    if (mounted) {
      setState(() {
        _future = _load();
      });
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: Text('${ticketStateLabel(widget.state)} · ${widget.project.label}', overflow: TextOverflow.ellipsis)),
        body: FutureBuilder<List<TicketRow>>(
          future: _future,
          builder: (context, snap) {
            if (snap.connectionState == ConnectionState.waiting) return const SkeletonList();
            if (snap.hasError) return ErrorBody(message: '${snap.error}'.replaceFirst('Exception: ', ''));
            final rows = snap.data!;
            if (rows.isEmpty) return const EmptyState(icon: Icons.confirmation_number_outlined, title: 'No tickets in this state');
            return ListView(children: [for (final t in rows) TicketTile(ticket: t, onTap: () => _open(t))]);
          },
        ),
      );
}
