import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/spacing.dart';
import '../../../core/theme.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../runs/domain/run.dart';
import '../../runs/presentation/run_detail_screen.dart';
import '../../sessions/domain/session.dart';
import '../data/inbox_actions.dart';
import '../data/inbox_notifier.dart';
import '../domain/inbox_item.dart';
import 'inbox_row.dart';

/// Desktop layout (list left, detail right) from this width; one column below it.
const inboxWideWidth = 840.0;

enum InboxGrouping { state, project }

/// The Inbox body (proposals 79 U1b, 84 L3): groups by state — **Needs you**, **Running**
/// (one count line), **Done** (In review then FYI, collapsed, one Clear all) — and the
/// snoozed rows behind a count; or the same rows by project. One header row: the project
/// filter, and a view menu for grouping and section. Filters live only while the view does.
/// Phone: one column, swipe right Done / left Snooze with Undo, tap = peek sheet.
/// Desktop: list and detail; J/K move, E done, H snooze, Enter open, Space peek. Shared by
/// the phone panel and the desktop page; the host owns navigation through [onOpenItem] /
/// [onOpenSession].
class InboxView extends ConsumerStatefulWidget {
  const InboxView({
    super.key,
    required this.projects,
    required this.sessions,
    required this.onOpenItem,
    required this.onOpenSession,
    required this.onRefresh,
    this.titles = const {},
    this.activeSessionId,
  });

  final List<Project> projects;
  final List<Session> sessions;
  final Map<String, String> titles; // live chat titles by session id
  final String? activeSessionId;
  final void Function(InboxItem) onOpenItem;
  final void Function(Session) onOpenSession;
  final Future<void> Function() onRefresh;

  @override
  ConsumerState<InboxView> createState() => _InboxViewState();
}

class _InboxViewState extends ConsumerState<InboxView> {
  InboxGrouping _grouping = InboxGrouping.state;
  final Set<String?> _projectFilter = {}; // empty = every project; null = no project
  InboxSection? _sectionFilter;
  bool _doneOpen = false;
  bool _workingOpen = false;
  bool _snoozedOpen = false;
  String? _selected; // desktop
  List<String> _order = const []; // row ids as listed, for J/K
  Creds? _runsFor;
  List<RunSummary> _runs = const [];
  final _focus = FocusNode(debugLabel: 'inbox');

  /// Rows swiped away on the phone, hidden here; the call goes out when the Undo snackbar
  /// closes without Undo (the daemon has no un-done / un-snooze), even after this view is
  /// gone: the snackbar lives in the app's messenger.
  final _pending = <String, Future<bool> Function()>{};

  InboxNotifier get _notifier => ref.read(inboxProvider.notifier);

  @override
  void dispose() {
    _focus.dispose();
    super.dispose();
  }

  Future<void> _loadRuns(Creds creds) async {
    try {
      final runs = await ref.read(inboxRunningRunsProvider)(creds);
      if (mounted) setState(() => _runs = runs);
    } catch (_) {} // the Working line just shows no runs
  }

  String _projectName(String? id) =>
      id == null ? 'General' : (widget.projects.where((p) => p.id == id).firstOrNull?.label ?? 'Unknown project');

  InboxRowData _data(InboxItem i, DateTime now) => InboxRowData(
        item: i,
        title: inboxTitle(i, session: widget.sessions.where((s) => s.id == i.targetId).firstOrNull, titles: widget.titles),
        project: i.projectId == null ? null : _projectName(i.projectId),
        age: inboxAge(i.updatedAt, now),
      );

  bool _keep(InboxItem i) =>
      !_pending.containsKey(i.id) &&
      (_projectFilter.isEmpty || _projectFilter.contains(i.projectId)) && (_sectionFilter == null || sectionOfItem(i) == _sectionFilter);

  // --- actions ---------------------------------------------------------------------

  void _snack(String text) => ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(text)));

  /// Run an inbox action; say so when it was rolled back.
  Future<void> _run(Future<bool> action) async {
    if (!await action && mounted) _snack('Could not update the inbox. Try again.');
  }

  void _swiped(InboxItem i, {required bool done}) {
    final notifier = _notifier;
    setState(() => _pending[i.id] = done ? () => notifier.done(i.id) : () => notifier.snooze(i.id, snoozeInOneHour(DateTime.now())));
    final messenger = ScaffoldMessenger.maybeOf(context);
    if (messenger == null) return _commit(i.id);
    messenger.hideCurrentSnackBar(); // an earlier swipe's snackbar closes and commits
    messenger
        .showSnackBar(SnackBar(
          content: Text(done ? 'Marked done' : 'Snoozed for an hour'),
          persist: false, // an action snackbar stays by default; this one times out and commits
          action: SnackBarAction(label: 'Undo', onPressed: () => mounted ? setState(() => _pending.remove(i.id)) : _pending.remove(i.id)),
        ))
        .closed
        .then((why) {
      if (why != SnackBarClosedReason.action) _commit(i.id);
    });
  }

  /// Send a swiped row's call; a failure puts the row back (the notifier restores it).
  void _commit(String id) {
    final call = _pending.remove(id);
    if (call == null) return;
    final result = call(); // drops the row from the notifier before the rebuild
    if (mounted) setState(() {});
    result.then((ok) {
      if (!ok && mounted) _snack('Could not update the inbox. Try again.');
    });
  }

  void _open(InboxItem i) {
    _notifier.markRead(i.id);
    widget.onOpenItem(i);
  }

  void _menu(InboxItem i, InboxMenu m) {
    switch (m) {
      case InboxMenu.open:
        _open(i);
      case InboxMenu.done:
        _run(_notifier.done(i.id));
      case InboxMenu.hour:
        _run(_notifier.snooze(i.id, snoozeInOneHour(DateTime.now())));
      case InboxMenu.tomorrow:
        _run(_notifier.snooze(i.id, snoozeTomorrow(DateTime.now())));
    }
  }

  /// E / H on the desktop: act on the selected row and select the one after it.
  void _actOnSelected(InboxMenu m) {
    final id = _selected;
    final i = ref.read(inboxProvider).items.where((x) => x.id == id).firstOrNull;
    if (i == null) return;
    final at = _order.indexOf(i.id);
    final next = at + 1 < _order.length ? _order[at + 1] : (at > 0 ? _order[at - 1] : null);
    setState(() => _selected = next);
    _menu(i, m);
  }

  Future<void> _primary(InboxItem i, InboxPrimary p, {bool allow = true}) async {
    final creds = _notifier.creds;
    if (creds == null) return;
    final actions = ref.read(inboxActionsFactoryProvider)(creds);
    try {
      switch (p) {
        case InboxPrimary.allow:
          if (!await actions.answerPermission(i.targetId, allow: allow)) _snack('Nothing is waiting for an answer any more.');
        case InboxPrimary.answer:
          _open(i);
        case InboxPrimary.approve:
          final id = int.tryParse(i.targetId);
          if (id == null) return;
          await actions.approveTicket(id);
          _snack('Ticket approved.');
        case InboxPrimary.merge:
          final pid = i.projectId;
          final item = pid == null ? null : await actions.mergeItem(pid, i.targetId);
          if (!mounted) return;
          if (item == null || item.testedSha == null || item.state != 'awaiting_approval') {
            _snack('This merge is not waiting for approval any more.');
            return;
          }
          final ok = await showDialog<bool>(
            context: context,
            builder: (ctx) => AlertDialog(
              title: Text('Merge into ${item.target}?'),
              content: Text('${_data(i, DateTime.now()).title}\n${inboxContextText(i)}\nTested commit ${item.testedSha!.substring(0, item.testedSha!.length.clamp(0, 12))}'),
              actions: [
                TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
                FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Merge')),
              ],
            ),
          );
          if (ok != true) return;
          await actions.merge(item);
          _snack('Merge approved.');
        case InboxPrimary.raise:
          final usd = await _askRaise(i);
          if (usd == null) return;
          await actions.raiseBudget(i.targetId, usd);
          _snack('Budget raised.');
          // The daemon does not resolve a budget row on a raise; the owner's raise answers it.
          await _run(_notifier.done(i.id));
      }
    } catch (e) {
      if (mounted) _snack('Could not do that: ${'$e'.replaceFirst('Exception: ', '')}');
    }
  }

  /// The new cap for a budget-paused task, prefilled with double the current cap.
  Future<double?> _askRaise(InboxItem i) {
    final m = RegExp(r'\$([\d.]+)\s*/\s*\$([\d.]+)').firstMatch(i.context);
    return showDialog<double>(context: context, builder: (_) => _RaiseDialog(cap: m == null ? null : double.tryParse(m.group(2)!)));
  }

  Future<void> _peek(InboxItem i) async {
    _notifier.markRead(i.id);
    await showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (ctx) => SafeArea(
        child: InboxPeek(
          data: _data(i, DateTime.now()),
          onMenu: (m) {
            Navigator.pop(ctx);
            _menu(i, m);
          },
          onPrimary: (p, {allow = true}) {
            Navigator.pop(ctx);
            _primary(i, p, allow: allow);
          },
        ),
      ),
    );
  }

  KeyEventResult _key(FocusNode _, KeyEvent e) {
    if (e is! KeyDownEvent && e is! KeyRepeatEvent) return KeyEventResult.ignored;
    if (HardwareKeyboard.instance.isControlPressed || HardwareKeyboard.instance.isMetaPressed || HardwareKeyboard.instance.isAltPressed) {
      return KeyEventResult.ignored;
    }
    final k = e.logicalKey;
    void move(int by) {
      if (_order.isEmpty) return;
      final at = _order.indexOf(_selected ?? '');
      final next = at < 0 ? 0 : (at + by).clamp(0, _order.length - 1);
      setState(() => _selected = _order[next]);
    }

    InboxItem? sel() => ref.read(inboxProvider).items.where((x) => x.id == _selected).firstOrNull;
    if (k == LogicalKeyboardKey.keyJ) {
      move(1);
    } else if (k == LogicalKeyboardKey.keyK) {
      move(-1);
    } else if (k == LogicalKeyboardKey.keyE) {
      _actOnSelected(InboxMenu.done);
    } else if (k == LogicalKeyboardKey.keyH) {
      _actOnSelected(InboxMenu.hour);
    } else if (k == LogicalKeyboardKey.enter || k == LogicalKeyboardKey.numpadEnter) {
      final i = sel();
      if (i != null) _open(i);
    } else if (k == LogicalKeyboardKey.space) {
      final i = sel();
      if (i != null) _peek(i);
    } else {
      return KeyEventResult.ignored;
    }
    return KeyEventResult.handled;
  }

  // --- build -----------------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final inbox = ref.watch(inboxProvider);
    final creds = _notifier.creds;
    if (creds != null && !identical(creds, _runsFor)) {
      _runsFor = creds;
      Future.microtask(() => _loadRuns(creds));
    }
    return LayoutBuilder(builder: (context, box) {
      final wide = box.maxWidth >= inboxWideWidth;
      final list = Column(children: [
        _Toolbar(
          grouping: _grouping,
          onGrouping: (g) => setState(() => _grouping = g),
          projects: {for (final i in [...inbox.items, ...inbox.snoozed]) i.projectId}.toList()
            ..sort((a, b) => _projectName(a).toLowerCase().compareTo(_projectName(b).toLowerCase())),
          projectName: _projectName,
          projectFilter: _projectFilter,
          onProject: (id) => setState(() => _projectFilter.contains(id) ? _projectFilter.remove(id) : _projectFilter.add(id)),
          section: _sectionFilter,
          onSection: (s) => setState(() => _sectionFilter = s),
        ),
        const Divider(height: 1),
        Expanded(child: _list(inbox, wide)),
      ]);
      if (!wide) return list;
      final selected = inbox.items.where((i) => i.id == _selected).firstOrNull;
      return Focus(
        focusNode: _focus,
        autofocus: true,
        onKeyEvent: _key,
        child: Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Expanded(flex: 3, child: list),
          const VerticalDivider(width: 1),
          Expanded(
            flex: 2,
            child: selected == null
                ? const EmptyState(
                    icon: Icons.keyboard_outlined,
                    title: 'Select a row',
                    hint: 'J / K move, E done, H snooze, Enter open, Space peek.',
                  )
                : SingleChildScrollView(
                    child: InboxPeek(
                      data: _data(selected, DateTime.now()),
                      onMenu: (m) => m == InboxMenu.done || m == InboxMenu.hour || m == InboxMenu.tomorrow
                          ? _actOnSelected(m)
                          : _menu(selected, m),
                      onPrimary: (p, {allow = true}) => _primary(selected, p, allow: allow),
                    ),
                  ),
          ),
        ]),
      );
    });
  }

  Widget _list(InboxState inbox, bool wide) {
    final now = DateTime.now();
    final rows = inbox.items.where(_keep).toList();
    final order = <String>[];
    final entries = <WidgetBuilder>[if (inbox.offline) (_) => const _OfflineHint()];

    void addRow(InboxItem i, {bool primary = false}) {
      order.add(i.id);
      final data = _data(i, now);
      entries.add((_) {
        final row = InboxRow(
          data: data,
          selected: wide && i.id == _selected,
          onTap: wide
              ? () {
                  setState(() => _selected = i.id);
                  _notifier.markRead(i.id);
                  _focus.requestFocus();
                }
              : () => _peek(i),
          showProject: _projectFilter.length != 1,
          onMenu: (m) => _menu(i, m),
          onPrimary: primary ? (p, {allow = true}) => _primary(i, p, allow: allow) : null,
        );
        if (wide) return row;
        // The swipes have a screen-reader twin: the same actions as custom semantics actions.
        return Semantics(
          customSemanticsActions: {
            const CustomSemanticsAction(label: 'Mark done'): () => _menu(i, InboxMenu.done),
            const CustomSemanticsAction(label: 'Snooze for an hour'): () => _menu(i, InboxMenu.hour),
            const CustomSemanticsAction(label: 'Snooze until tomorrow'): () => _menu(i, InboxMenu.tomorrow),
          },
          child: Dismissible(
            key: ValueKey('swipe-${i.id}'),
            background: const _SwipeBg(icon: Icons.done, label: 'Done', start: true),
            secondaryBackground: const _SwipeBg(icon: Icons.snooze, label: 'Snooze', start: false),
            // The row leaves the list at once; Undo brings it back, a failed call puts it back.
            onDismissed: (d) => _swiped(i, done: d == DismissDirection.startToEnd),
            child: row,
          ),
        );
      });
    }

    if (_grouping == InboxGrouping.state) {
      final by = sectionInbox(rows);
      final needs = by[InboxSection.needsYou]!;
      // Done: finished work to review, then FYI; [rows] already holds only the filtered section.
      final done = [...by[InboxSection.review]!, ...by[InboxSection.fyi]!];
      if (_sectionFilter == null || _sectionFilter == InboxSection.needsYou) {
        entries.add((ctx) => _SectionHeader(InboxSection.needsYou.label, count: needs.length, color: AppTokens.of(ctx).needsYou));
        if (inbox.loaded && needs.isEmpty) entries.add((_) => const _EmptyLine(icon: Icons.inbox_outlined, text: 'Nothing needs you'));
        for (final i in needs) {
          addRow(i, primary: true);
        }
      }
      if (_sectionFilter == null) _addWorking(entries);
      if ((_sectionFilter == null && done.isNotEmpty) || _sectionFilter == InboxSection.review || _sectionFilter == InboxSection.fyi) {
        final open = _doneOpen || _sectionFilter != null;
        entries.add((ctx) => _SectionHeader(
              'Done',
              count: done.length,
              color: AppTokens.of(ctx).done,
              open: open,
              onToggle: () => setState(() => _doneOpen = !_doneOpen),
              trailing: done.isEmpty ? null : TextButton(onPressed: () => _run(_notifier.doneAll(done.map((i) => i.id))), child: const Text('Clear all')),
            ));
        if (open) done.forEach(addRow);
      }
    } else {
      final groups = groupInbox(rows, {for (final p in widget.projects) p.id: p.label});
      if (inbox.loaded && groups.isEmpty) entries.add((_) => const _EmptyLine(icon: Icons.inbox_outlined, text: 'Nothing in the inbox'));
      for (final g in groups) {
        entries.add((_) => _SectionHeader(g.name, count: g.items.length));
        for (final i in g.items) {
          addRow(i, primary: sectionOfItem(i) == InboxSection.needsYou);
        }
      }
    }

    if (_sectionFilter == null && _grouping == InboxGrouping.project) _addWorking(entries);
    _addSnoozed(entries, inbox.snoozed.where(_keep).toList(), now);
    _order = order;
    if (_selected != null && !order.contains(_selected)) _selected = null;

    return RefreshIndicator(
      onRefresh: () async {
        final creds = _notifier.creds;
        await Future.wait([widget.onRefresh(), _notifier.refresh(), if (creds != null) _loadRuns(creds)]);
      },
      // Flattened so the list stays lazy however many rows there are.
      child: ListView.builder(
        physics: const AlwaysScrollableScrollPhysics(),
        itemCount: entries.length,
        itemBuilder: (context, i) => entries[i](context),
      ),
    );
  }

  void _addWorking(List<WidgetBuilder> entries) {
    final running = widget.sessions
        .where((s) => s.isLive && s.canOpen && (_projectFilter.isEmpty || _projectFilter.contains(s.projectId)))
        .toList()
      ..sort((a, b) => b.createdAt.compareTo(a.createdAt));
    final runs = _runs.where((r) => _projectFilter.isEmpty || _projectFilter.contains(r.projectId)).toList();
    final parts = [
      if (running.isNotEmpty) '${running.length} ${running.length == 1 ? 'session' : 'sessions'}',
      if (runs.isNotEmpty) '${runs.length} ${runs.length == 1 ? 'run' : 'runs'}',
    ];
    final empty = parts.isEmpty;
    entries.add((ctx) => _SectionHeader(
          'Running · ${empty ? 'nothing' : parts.join(', ')}',
          color: AppTokens.of(ctx).running,
          open: empty ? null : _workingOpen,
          onToggle: empty ? null : () => setState(() => _workingOpen = !_workingOpen),
        ));
    if (!_workingOpen || empty) return;
    final needing = ref.read(inboxProvider).sessionsNeedingYou;
    final names = {for (final p in widget.projects) p.id: p.label};
    for (final s in running) {
      entries.add((ctx) => ListTile(
            dense: true,
            visualDensity: VisualDensity.compact,
            selected: s.id == widget.activeSessionId,
            selectedTileColor: Theme.of(ctx).colorScheme.secondaryContainer,
            leading: Icon(s.kind == 'claude' ? Icons.smart_toy_outlined : Icons.terminal, color: Theme.of(ctx).colorScheme.primary),
            title: Text(widget.titles[s.id] ?? s.label, maxLines: 1, overflow: TextOverflow.ellipsis),
            subtitle: Text(names[s.projectId] ?? s.projectId, maxLines: 1, overflow: TextOverflow.ellipsis),
            trailing: Icon(
              Icons.circle,
              size: 10,
              color: needing.contains(s.id) ? Theme.of(ctx).colorScheme.error : Theme.of(ctx).colorScheme.primary,
              semanticLabel: needing.contains(s.id) ? 'Needs you' : 'Live',
            ),
            onTap: () => widget.onOpenSession(s),
          ));
    }
    for (final r in runs) {
      entries.add((ctx) => ListTile(
            dense: true,
            visualDensity: VisualDensity.compact,
            leading: Icon(Icons.account_tree_outlined, color: Theme.of(ctx).colorScheme.primary),
            title: Text(r.title.isEmpty ? 'Run' : r.title, maxLines: 1, overflow: TextOverflow.ellipsis),
            subtitle: Text(names[r.projectId] ?? r.projectId, maxLines: 1, overflow: TextOverflow.ellipsis),
            onTap: () {
              final creds = _notifier.creds;
              if (creds != null) Navigator.of(ctx).push(sharedAxisRoute(RunDetailScreen(creds: creds, runId: r.id)));
            },
          ));
    }
  }

  void _addSnoozed(List<WidgetBuilder> entries, List<InboxItem> snoozed, DateTime now) {
    if (snoozed.isEmpty) return;
    entries.add((_) => _SectionHeader('Snoozed', count: snoozed.length, open: _snoozedOpen, onToggle: () => setState(() => _snoozedOpen = !_snoozedOpen)));
    if (!_snoozedOpen) return;
    for (final i in snoozed) {
      final data = _data(i, now);
      entries.add((_) => InboxRow(data: data, dimmed: true, onTap: () => widget.onOpenItem(i), onMenu: null, onPrimary: null));
    }
  }
}

class _RaiseDialog extends StatefulWidget {
  const _RaiseDialog({required this.cap});
  final double? cap;

  @override
  State<_RaiseDialog> createState() => _RaiseDialogState();
}

class _RaiseDialogState extends State<_RaiseDialog> {
  late final _ctrl = TextEditingController(text: widget.cap == null ? '' : (widget.cap! * 2).toStringAsFixed(2));
  String? _error;

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  void _submit() {
    final cap = widget.cap;
    final v = double.tryParse(_ctrl.text.trim());
    if (v == null || v <= 0 || (cap != null && v <= cap)) {
      setState(() => _error = cap == null ? 'Enter an amount' : 'Must be more than the current cap');
      return;
    }
    Navigator.pop(context, v);
  }

  @override
  Widget build(BuildContext context) {
    final cap = widget.cap;
    return AlertDialog(
      title: const Text('Raise the budget'),
      content: TextField(
        controller: _ctrl,
        autofocus: true,
        keyboardType: const TextInputType.numberWithOptions(decimal: true),
        onSubmitted: (_) => _submit(),
        decoration: InputDecoration(
          prefixText: r'$',
          labelText: cap == null ? 'New cap' : 'New cap (now \$${cap.toStringAsFixed(2)})',
          errorText: _error,
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
        FilledButton(onPressed: _submit, child: const Text('Raise')),
      ],
    );
  }
}

class _Toolbar extends StatelessWidget {
  const _Toolbar({
    required this.grouping,
    required this.onGrouping,
    required this.projects,
    required this.projectName,
    required this.projectFilter,
    required this.onProject,
    required this.section,
    required this.onSection,
  });
  final InboxGrouping grouping;
  final void Function(InboxGrouping) onGrouping;
  final List<String?> projects;
  final String Function(String?) projectName;
  final Set<String?> projectFilter;
  final void Function(String?) onProject;
  final InboxSection? section;
  final void Function(InboxSection?) onSection;

  @override
  Widget build(BuildContext context) {
    final projectLabel = projectFilter.isEmpty
        ? 'All projects'
        : projectFilter.length == 1
            ? projectName(projectFilter.single)
            : '${projectFilter.length} projects';
    Widget pick(String label, bool on, VoidCallback onPressed) => MenuItemButton(
          leadingIcon: Icon(Icons.check, size: 18, color: on ? null : Colors.transparent),
          onPressed: onPressed,
          child: Text(label),
        );
    // One row (proposal 84 L3): the project filter, then grouping and section behind one menu.
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: Spacing.sm, vertical: Spacing.xs),
      child: Row(children: [
        Expanded(
          child: Align(
            alignment: AlignmentDirectional.centerStart,
            child: MenuAnchor(
              menuChildren: [
                for (final p in projects)
                  CheckboxMenuButton(
                    key: ValueKey('inbox-filter-${p ?? '-'}'),
                    value: projectFilter.contains(p),
                    closeOnActivate: false,
                    onChanged: (_) => onProject(p),
                    child: Text(projectName(p)),
                  ),
              ],
              builder: (context, c, _) => TextButton.icon(
                icon: const Icon(Icons.filter_list, size: 18),
                label: Text(projectLabel, overflow: TextOverflow.ellipsis),
                onPressed: projects.isEmpty && projectFilter.isEmpty ? null : () => c.isOpen ? c.close() : c.open(),
              ),
            ),
          ),
        ),
        MenuAnchor(
          menuChildren: [
            pick('By state', grouping == InboxGrouping.state, () => onGrouping(InboxGrouping.state)),
            pick('By project', grouping == InboxGrouping.project, () => onGrouping(InboxGrouping.project)),
            const Divider(height: 1),
            pick('All sections', section == null, () => onSection(null)),
            for (final s in InboxSection.values) pick(s.label, section == s, () => onSection(s)),
          ],
          builder: (context, c, _) {
            void toggle() => c.isOpen ? c.close() : c.open();
            final s = section;
            return s == null
                ? IconButton(tooltip: 'View options', icon: const Icon(Icons.tune, size: 20), onPressed: toggle)
                : Tooltip(
                    message: 'View options',
                    child: TextButton.icon(
                      icon: const Icon(Icons.tune, size: 18),
                      label: Text(s.label),
                      onPressed: toggle,
                    ),
                  );
          },
        ),
      ]),
    );
  }
}

class _SwipeBg extends StatelessWidget {
  const _SwipeBg({required this.icon, required this.label, required this.start});
  final IconData icon;
  final String label;
  final bool start;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Container(
      color: start ? scheme.primaryContainer : scheme.tertiaryContainer,
      alignment: start ? Alignment.centerLeft : Alignment.centerRight,
      padding: const EdgeInsets.symmetric(horizontal: Spacing.lg),
      child: Row(mainAxisSize: MainAxisSize.min, children: [Icon(icon, size: 20), const SizedBox(width: Spacing.xs), Text(label)]),
    );
  }
}

class _OfflineHint extends StatelessWidget {
  const _OfflineHint();

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Container(
      color: scheme.surfaceContainerHighest,
      padding: const EdgeInsets.symmetric(horizontal: Spacing.lg, vertical: Spacing.sm),
      child: Row(children: [
        Icon(Icons.cloud_off_outlined, size: 16, color: scheme.onSurfaceVariant),
        const SizedBox(width: Spacing.sm),
        Expanded(child: Text('Offline. Showing the last list.', style: Theme.of(context).textTheme.bodySmall)),
      ]),
    );
  }
}

/// A section or group line. [open] non-null makes it a toggle (▾ open, ▸ collapsed).
class _SectionHeader extends StatelessWidget {
  const _SectionHeader(this.title, {this.count = 0, this.color, this.open, this.onToggle, this.trailing});
  final String title;
  final Color? color; // primary when null
  final int count;
  final bool? open;
  final VoidCallback? onToggle;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return InkWell(
      onTap: onToggle,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(Spacing.lg, Spacing.md, Spacing.sm, Spacing.xs),
        child: Row(children: [
          Expanded(
            child: Text(
              count > 0 ? '$title · $count' : title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: AppTokens.of(context).heading.copyWith(color: color ?? theme.colorScheme.primary),
            ),
          ),
          ?trailing,
          if (open != null) Icon(open! ? Icons.expand_more : Icons.chevron_right, size: 20, color: theme.colorScheme.onSurfaceVariant),
        ]),
      ),
    );
  }
}

class _EmptyLine extends StatelessWidget {
  const _EmptyLine({required this.icon, required this.text});
  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).colorScheme.onSurfaceVariant;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: Spacing.lg, vertical: Spacing.md),
      child: Row(children: [
        Icon(icon, size: 18, color: muted),
        const SizedBox(width: Spacing.sm),
        Expanded(child: Text(text, style: TextStyle(color: muted))),
      ]),
    );
  }
}
