import 'dart:math';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../../core/errors.dart';
import '../../../core/platform.dart';
import '../../../core/providers.dart';
import '../../../core/spacing.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../sessions/domain/session.dart';
import '../data/ticket_api.dart';
import '../data/ticket_review_api.dart';
import '../domain/ticket.dart';
import 'ticket_actions.dart';
import 'ticket_detail_screen.dart';

/// Opens a project's tickets (proposal 75 Q8/Q9): a bottom sheet on mobile, a dialog on
/// desktop, next to Notes.
Future<void> showProjectTickets(BuildContext context, Creds creds, Project project) {
  final panel = TicketListPanel(creds: creds, project: project);
  if (isMobile) {
    return showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (ctx) => SizedBox(height: MediaQuery.sizeOf(ctx).height * 0.8, child: panel),
    );
  }
  return showDialog<void>(
    context: context,
    builder: (_) => Dialog(child: SizedBox(width: 520, height: 640, child: panel)),
  );
}

/// The list grouped by state (Q9): waiting on you, in progress, ready for review, recently
/// done (collapsed). Rejected tickets only with the filter on. The built filter shows only
/// open tickets a session flagged built (proposal 85). Long-press a row (or tick its box on
/// desktop, shift-click for a range) to select tickets and act on them in one batch.
class TicketListPanel extends StatefulWidget {
  const TicketListPanel({super.key, required this.creds, required this.project, this.api, this.reviewApi});
  final Creds creds;
  final Project project;

  /// Tests inject fakes; the app builds them from [creds].
  final TicketApi? api;
  final TicketReviewApi? reviewApi;

  @override
  State<TicketListPanel> createState() => _TicketListPanelState();
}

class _TicketListPanelState extends State<TicketListPanel> {
  late final TicketApi _api = widget.api ?? TicketApi(dioFor(widget.creds));
  late final TicketReviewApi _reviewApi = widget.reviewApi ?? TicketReviewApi(dioFor(widget.creds));
  late Future<List<TicketRow>> _future = _load();
  bool _rejected = false;
  bool _builtOnly = false;
  final _selected = <int>{};
  int? _anchor; // the last row ticked: a shift-click selects from here
  List<TicketRow> _visible = const []; // rows in display order, for ranges and select all
  bool _busy = false;

  Future<List<TicketRow>> _load() => _api.list(widget.project.id, includeRejected: _rejected);

  void _reload() => setState(() {
        _future = _load();
      });

  void _setFilter(VoidCallback change) {
    change();
    _selected.clear(); // never act on rows the filter hides
    _anchor = null;
    _reload();
  }

  Future<void> _open(TicketRow t) async {
    await Navigator.of(context).push(sharedAxisRoute(TicketDetailScreen(creds: widget.creds, ticketId: t.id, api: widget.api, reviewApi: widget.reviewApi)));
    if (mounted) _reload();
  }

  Future<void> _new() async {
    final made = await Navigator.of(context).push<bool>(sharedAxisRoute(NewTicketScreen(creds: widget.creds, projectId: widget.project.id, api: widget.api)));
    if (made == true && mounted) _reload();
  }

  void _toggle(TicketRow t) {
    final i = _visible.indexWhere((r) => r.id == t.id);
    final a = _anchor == null ? -1 : _visible.indexWhere((r) => r.id == _anchor);
    setState(() {
      if (HardwareKeyboard.instance.isShiftPressed && a >= 0 && i >= 0) {
        for (var k = min(a, i); k <= max(a, i); k++) {
          _selected.add(_visible[k].id);
        }
      } else if (!_selected.remove(t.id)) {
        _selected.add(t.id);
      }
      _anchor = t.id;
    });
  }

  Future<void> _batch(String action) async {
    final ids = [for (final r in _visible) if (_selected.contains(r.id)) r.id];
    if (ids.isEmpty || _busy) return;
    final messenger = ScaffoldMessenger.maybeOf(context);
    if (action == 'close' && ids.length > 1) {
      final ok = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: Text('Close ${ids.length} tickets as done?'),
          content: const Text('Each reporter gets a message in Discord.'),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Close as done')),
          ],
        ),
      );
      if (ok != true || !mounted) return;
    }
    setState(() => _busy = true);
    try {
      final results = await _reviewApi.batch(widget.project.id, action, ids);
      if (!mounted) return;
      final numbers = {for (final r in _visible) r.id: r.number};
      final failed = [for (final r in results) if (!r.ok) r];
      setState(() {
        for (final r in results) {
          if (r.ok) _selected.remove(r.id);
        }
        _future = _load();
      });
      if (failed.isEmpty) {
        messenger?.showSnackBar(SnackBar(content: Text('${results.length} ${results.length == 1 ? 'ticket' : 'tickets'} updated.')));
      } else {
        await _showResults(results.length - failed.length, failed, numbers);
      }
    } catch (e) {
      messenger?.showSnackBar(SnackBar(content: Text(friendlyError(e))));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _showResults(int ok, List<TicketBatchResult> failed, Map<int, int> numbers) => showModalBottomSheet<void>(
        context: context,
        showDragHandle: true,
        builder: (ctx) {
          final theme = Theme.of(ctx);
          return SafeArea(
            child: ListView(
              shrinkWrap: true,
              padding: const EdgeInsets.fromLTRB(Spacing.lg, 0, Spacing.lg, Spacing.lg),
              children: [
                Text('$ok done, ${failed.length} failed', style: theme.textTheme.titleMedium),
                const SizedBox(height: Spacing.sm),
                for (final f in failed)
                  ListTile(
                    dense: true,
                    contentPadding: EdgeInsets.zero,
                    leading: Icon(Icons.error_outline, color: theme.colorScheme.error),
                    title: Text(numbers[f.id] == null ? 'Ticket ${f.id}' : '#${numbers[f.id]}'),
                    subtitle: Text(ticketBatchErrorText(f.error)),
                  ),
              ],
            ),
          );
        },
      );

  Widget _header(ThemeData theme, List<TicketRow>? rows) {
    if (_selected.isNotEmpty) {
      return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          IconButton(tooltip: 'Clear selection', icon: const Icon(Icons.close), onPressed: () => setState(_selected.clear)),
          Expanded(child: Text('${_selected.length} selected', style: theme.textTheme.titleMedium)),
          TextButton(
            onPressed: () => setState(() => _selected.addAll(_visible.map((r) => r.id))),
            child: const Text('Select all in this filter'),
          ),
        ]),
        Wrap(spacing: Spacing.sm, runSpacing: Spacing.xs, children: [
          FilledButton.tonal(onPressed: _busy ? null : () => _batch('close'), child: const Text('Close as done')),
          FilledButton.tonal(onPressed: _busy ? null : () => _batch('send_review'), child: const Text('Send for review')),
          OutlinedButton(onPressed: _busy ? null : () => _batch('not_done'), child: const Text('Not done')),
        ]),
      ]);
    }
    final built = rows?.where((r) => r.awaitingReview).length;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Row(
        children: [
          Expanded(child: Text('Tickets · ${widget.project.label}', style: theme.textTheme.titleMedium, overflow: TextOverflow.ellipsis)),
          TextButton.icon(icon: const Icon(Icons.add, size: 18), label: const Text('New ticket'), onPressed: _new),
        ],
      ),
      Wrap(spacing: Spacing.sm, runSpacing: Spacing.xs, children: [
        FilterChip(
          label: Text(built == null ? 'Built — awaiting review' : 'Built — awaiting review ($built)'),
          selected: _builtOnly,
          onSelected: (v) => _setFilter(() => _builtOnly = v),
        ),
        FilterChip(
          label: const Text('Show rejected'),
          selected: _rejected,
          onSelected: (v) => _setFilter(() => _rejected = v),
        ),
      ]),
    ]);
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return FutureBuilder<List<TicketRow>>(
      future: _future,
      builder: (context, snap) {
        final loading = snap.connectionState == ConnectionState.waiting;
        return Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(Spacing.lg, Spacing.xs, Spacing.sm, Spacing.xs),
              child: _header(theme, loading ? null : snap.data),
            ),
            Expanded(
              child: RefreshIndicator(
                onRefresh: () async => _reload(),
                child: Builder(builder: (context) {
                  if (loading) return const SkeletonList();
                  if (snap.hasError) return ErrorBody(message: '${snap.error}'.replaceFirst('Exception: ', ''));
                  final groups = groupTickets(_builtOnly ? snap.data!.where((r) => r.awaitingReview) : snap.data!);
                  _visible = [for (final l in groups.values) ...l];
                  if (groups.isEmpty) {
                    return _builtOnly
                        ? const EmptyState(icon: Icons.build_circle_outlined, title: 'Nothing built awaiting review', hint: 'Tickets a session marks built show up here.')
                        : const EmptyState(icon: Icons.confirmation_number_outlined, title: 'No open tickets', hint: 'Tickets filed from Discord show up here.');
                  }
                  Widget tile(TicketRow t) => TicketTile(
                        ticket: t,
                        onTap: () => _selected.isEmpty ? _open(t) : _toggle(t),
                        onLongPress: () => _toggle(t),
                        selected: _selected.contains(t.id),
                        onSelect: isMobile ? null : () => _toggle(t),
                      );
                  return ListView(
                    children: [
                      for (final e in groups.entries)
                        if (e.key == TicketGroup.done || e.key == TicketGroup.rejected)
                          ExpansionTile(
                            title: Text('${e.key.title} (${e.value.length})'),
                            children: [for (final t in e.value) tile(t)],
                          )
                        else ...[
                          Padding(
                            padding: const EdgeInsets.fromLTRB(Spacing.lg, Spacing.md, Spacing.lg, Spacing.xs),
                            child: Text('${e.key.title} (${e.value.length})', style: theme.textTheme.labelLarge),
                          ),
                          for (final t in e.value) tile(t),
                        ],
                    ],
                  );
                }),
              ),
            ),
          ],
        );
      },
    );
  }
}

/// `#number`, title, type and age (the Q9 row), and a badge when it is built awaiting review.
class TicketTile extends StatelessWidget {
  const TicketTile({
    super.key,
    required this.ticket,
    required this.onTap,
    this.projectName,
    this.showState = false,
    this.onLongPress,
    this.selected = false,
    this.onSelect,
  });
  final TicketRow ticket;
  final VoidCallback onTap;
  final VoidCallback? onLongPress;
  final bool selected;

  /// Desktop: a checkbox before the number toggles the row's selection.
  final VoidCallback? onSelect;

  /// Search results show which project the ticket is in.
  final String? projectName;

  /// Search results are not grouped by state, so each row says its own.
  final bool showState;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final merged = ticket.state == 'merged' && ticket.mergedInto != null ? ' · into #${ticket.mergedInto}' : '';
    final number = Text('#${ticket.number}', style: theme.textTheme.labelLarge);
    final select = onSelect;
    return ListTile(
      dense: true,
      selected: selected,
      leading: select == null
          ? number
          : Row(mainAxisSize: MainAxisSize.min, children: [
              Checkbox(value: selected, onChanged: (_) => select(), semanticLabel: 'Select ticket #${ticket.number}'),
              number,
            ]),
      title: Text(ticket.title.isEmpty ? 'Untitled' : ticket.title, maxLines: 2, overflow: TextOverflow.ellipsis),
      subtitle: Text(
        [
          ?projectName,
          ticketTypeLabel(ticket.type),
          if (showState || ticket.stillBroken) ticketStateLabel(ticket.state, stillBroken: ticket.stillBroken),
        ].join(' · ') + merged,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
      ),
      trailing: Row(mainAxisSize: MainAxisSize.min, children: [
        if (ticket.awaitingReview) ...[
          Tooltip(
            message: 'Built — awaiting review',
            child: Icon(Icons.build_circle_outlined, size: 16, color: theme.colorScheme.primary, semanticLabel: 'Built'),
          ),
          const SizedBox(width: Spacing.xs),
        ],
        Text(relativeAge(ticket.updatedAt)),
      ]),
      onTap: onTap,
      onLongPress: onLongPress,
    );
  }
}
