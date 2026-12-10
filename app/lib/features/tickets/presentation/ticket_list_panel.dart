import 'package:flutter/material.dart';

import '../../../core/platform.dart';
import '../../../core/providers.dart';
import '../../../core/spacing.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../sessions/domain/session.dart';
import '../data/ticket_api.dart';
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
/// done (collapsed). Rejected tickets only with the filter on.
class TicketListPanel extends StatefulWidget {
  const TicketListPanel({super.key, required this.creds, required this.project, this.api});
  final Creds creds;
  final Project project;

  /// Tests inject a fake; the app builds one from [creds].
  final TicketApi? api;

  @override
  State<TicketListPanel> createState() => _TicketListPanelState();
}

class _TicketListPanelState extends State<TicketListPanel> {
  late final TicketApi _api = widget.api ?? TicketApi(dioFor(widget.creds));
  late Future<List<TicketRow>> _future = _load();
  bool _rejected = false;

  Future<List<TicketRow>> _load() => _api.list(widget.project.id, includeRejected: _rejected);

  void _reload() => setState(() {
        _future = _load();
      });

  Future<void> _open(TicketRow t) async {
    await Navigator.of(context).push(sharedAxisRoute(TicketDetailScreen(creds: widget.creds, ticketId: t.id, api: widget.api)));
    if (mounted) _reload();
  }

  Future<void> _new() async {
    final made = await Navigator.of(context).push<bool>(sharedAxisRoute(NewTicketScreen(creds: widget.creds, projectId: widget.project.id, api: widget.api)));
    if (made == true && mounted) _reload();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(Spacing.lg, Spacing.xs, Spacing.sm, 0),
          child: Row(
            children: [
              Expanded(child: Text('Tickets · ${widget.project.label}', style: theme.textTheme.titleMedium, overflow: TextOverflow.ellipsis)),
              TextButton.icon(icon: const Icon(Icons.add, size: 18), label: const Text('New ticket'), onPressed: _new),
              FilterChip(
                label: const Text('Show rejected'),
                selected: _rejected,
                onSelected: (v) {
                  _rejected = v;
                  _reload();
                },
              ),
            ],
          ),
        ),
        Expanded(
          child: RefreshIndicator(
            onRefresh: () async => _reload(),
            child: FutureBuilder<List<TicketRow>>(
              future: _future,
              builder: (context, snap) {
                if (snap.connectionState == ConnectionState.waiting) return const SkeletonList();
                if (snap.hasError) return ErrorBody(message: '${snap.error}'.replaceFirst('Exception: ', ''));
                final groups = groupTickets(snap.data!);
                if (groups.isEmpty) {
                  return const EmptyState(icon: Icons.confirmation_number_outlined, title: 'No open tickets', hint: 'Tickets filed from Discord show up here.');
                }
                return ListView(
                  children: [
                    for (final e in groups.entries)
                      if (e.key == TicketGroup.done || e.key == TicketGroup.rejected)
                        ExpansionTile(
                          title: Text('${e.key.title} (${e.value.length})'),
                          children: [for (final t in e.value) TicketTile(ticket: t, onTap: () => _open(t))],
                        )
                      else ...[
                        Padding(
                          padding: const EdgeInsets.fromLTRB(Spacing.lg, Spacing.md, Spacing.lg, Spacing.xs),
                          child: Text('${e.key.title} (${e.value.length})', style: theme.textTheme.labelLarge),
                        ),
                        for (final t in e.value) TicketTile(ticket: t, onTap: () => _open(t)),
                      ],
                  ],
                );
              },
            ),
          ),
        ),
      ],
    );
  }
}

/// `#number`, title, type and age (the Q9 row).
class TicketTile extends StatelessWidget {
  const TicketTile({super.key, required this.ticket, required this.onTap, this.projectName, this.showState = false});
  final TicketRow ticket;
  final VoidCallback onTap;

  /// Search results show which project the ticket is in.
  final String? projectName;

  /// Search results are not grouped by state, so each row says its own.
  final bool showState;

  @override
  Widget build(BuildContext context) {
    final merged = ticket.state == 'merged' && ticket.mergedInto != null ? ' · into #${ticket.mergedInto}' : '';
    return ListTile(
      dense: true,
      leading: Text('#${ticket.number}', style: Theme.of(context).textTheme.labelLarge),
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
      trailing: Text(relativeAge(ticket.updatedAt)),
      onTap: onTap,
    );
  }
}
