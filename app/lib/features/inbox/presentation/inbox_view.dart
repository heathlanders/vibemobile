import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/spacing.dart';
import '../../sessions/domain/session.dart';
import '../data/inbox_notifier.dart';
import '../domain/inbox_item.dart';

/// The Inbox body (ADR 0033 §9): **Needs you** (open rows grouped by project), then
/// **Running sessions**. Shared by the phone panel and the desktop page; the host owns
/// navigation through [onOpenItem] / [onOpenSession].
class InboxView extends ConsumerWidget {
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
  Widget build(BuildContext context, WidgetRef ref) {
    final inbox = ref.watch(inboxProvider);
    final names = {for (final p in projects) p.id: p.label};
    final byId = {for (final s in sessions) s.id: s};
    final groups = groupInbox(inbox.items, names);
    final running = sessions.where((s) => s.isLive && s.canOpen).toList()..sort((a, b) => b.createdAt.compareTo(a.createdAt));
    final needing = inbox.sessionsNeedingYou;
    final now = DateTime.now();
    final notifier = ref.read(inboxProvider.notifier);

    // Flattened so the list stays lazy however many rows there are.
    final entries = <WidgetBuilder>[
      if (inbox.offline)
        (_) => const _OfflineHint(),
      (_) => _SectionHeader('Needs you', count: inbox.items.length),
      if (inbox.loaded && groups.isEmpty)
        (_) => const _EmptyLine(icon: Icons.inbox_outlined, text: 'Nothing needs you'),
      for (final g in groups) ...[
        (_) => _GroupHeader(g.name),
        for (final item in g.items)
          (ctx) => _InboxTile(
                item: item,
                title: item.targetKind == 'session' ? inboxSessionTitle(byId[item.targetId], titles) : inboxKindText(item.kind),
                subtitle: item.targetKind == 'session' ? inboxKindText(item.kind) : null,
                age: inboxAge(item.updatedAt, now),
                onTap: () {
                  notifier.markRead(item.id);
                  onOpenItem(item);
                },
                onDone: () => _run(ctx, notifier.done(item.id)),
                onSnooze: (until) => _run(ctx, notifier.snooze(item.id, until)),
              ),
      ],
      (_) => const _SectionHeader('Running sessions'),
      if (running.isEmpty)
        (_) => const _EmptyLine(icon: Icons.bolt_outlined, text: 'Nothing running')
      else
        for (final s in running)
          (ctx) => ListTile(
                dense: true,
                visualDensity: VisualDensity.compact,
                selected: s.id == activeSessionId,
                selectedTileColor: Theme.of(ctx).colorScheme.secondaryContainer,
                leading: Icon(s.kind == 'claude' ? Icons.smart_toy_outlined : Icons.terminal, color: Theme.of(ctx).colorScheme.primary),
                title: Text(titles[s.id] ?? s.label, maxLines: 1, overflow: TextOverflow.ellipsis),
                subtitle: Text(names[s.projectId] ?? s.projectId, maxLines: 1, overflow: TextOverflow.ellipsis),
                trailing: Icon(
                  Icons.circle,
                  size: 10,
                  color: needing.contains(s.id) ? Theme.of(ctx).colorScheme.error : Theme.of(ctx).colorScheme.primary,
                  semanticLabel: needing.contains(s.id) ? 'Needs you' : 'Live',
                ),
                onTap: () => onOpenSession(s),
              ),
    ];

    return RefreshIndicator(
      onRefresh: () async {
        await Future.wait([onRefresh(), notifier.refresh()]);
      },
      child: ListView.builder(
        physics: const AlwaysScrollableScrollPhysics(),
        itemCount: entries.length,
        itemBuilder: (context, i) => entries[i](context),
      ),
    );
  }

  /// Run an action; say so when it was rolled back.
  static Future<void> _run(BuildContext context, Future<bool> action) async {
    final messenger = ScaffoldMessenger.maybeOf(context);
    if (!await action) messenger?.showSnackBar(const SnackBar(content: Text('Could not update the inbox. Try again.')));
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

class _SectionHeader extends StatelessWidget {
  const _SectionHeader(this.title, {this.count = 0});
  final String title;
  final int count;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(Spacing.lg, Spacing.md, Spacing.lg, Spacing.xs),
      child: Text(
        count > 0 ? '$title · $count' : title,
        style: theme.textTheme.titleSmall?.copyWith(color: theme.colorScheme.primary),
      ),
    );
  }
}

class _GroupHeader extends StatelessWidget {
  const _GroupHeader(this.name);
  final String name;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(Spacing.lg, Spacing.sm, Spacing.lg, 0),
      child: Text(
        name,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: theme.textTheme.labelMedium?.copyWith(color: theme.colorScheme.onSurfaceVariant),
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

enum _Action { done, hour, tomorrow }

class _InboxTile extends StatelessWidget {
  const _InboxTile({
    required this.item,
    required this.title,
    required this.subtitle,
    required this.age,
    required this.onTap,
    required this.onDone,
    required this.onSnooze,
  });
  final InboxItem item;
  final String title;
  final String? subtitle;
  final String age;
  final VoidCallback onTap;
  final VoidCallback onDone;
  final void Function(DateTime until) onSnooze;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final unread = item.isUnread;
    final sub = [?subtitle, if (item.count > 1) '×${item.count}'].join(' · ');
    return ListTile(
      key: ValueKey('inbox-${item.id}'),
      dense: true,
      visualDensity: VisualDensity.compact,
      leading: Icon(inboxKindIcon(item), color: unread ? scheme.error : scheme.onSurfaceVariant),
      title: Text(
        title,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(fontWeight: unread ? FontWeight.w700 : FontWeight.w400),
      ),
      subtitle: sub.isEmpty ? null : Text(sub, maxLines: 1, overflow: TextOverflow.ellipsis),
      trailing: Row(mainAxisSize: MainAxisSize.min, children: [
        Text(age, style: Theme.of(context).textTheme.bodySmall),
        PopupMenuButton<_Action>(
          tooltip: 'Done or snooze',
          padding: EdgeInsets.zero,
          icon: const Icon(Icons.more_vert, size: 20),
          onSelected: (a) => switch (a) {
            _Action.done => onDone(),
            _Action.hour => onSnooze(snoozeInOneHour(DateTime.now())),
            _Action.tomorrow => onSnooze(snoozeTomorrow(DateTime.now())),
          },
          itemBuilder: (_) => const [
            PopupMenuItem(value: _Action.done, child: Text('Done')),
            PopupMenuItem(value: _Action.hour, child: Text('Snooze 1 hour')),
            PopupMenuItem(value: _Action.tomorrow, child: Text('Snooze until tomorrow 9:00')),
          ],
        ),
      ]),
      onTap: onTap,
    );
  }
}
