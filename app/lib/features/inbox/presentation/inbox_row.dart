import 'package:flutter/material.dart';

import '../../../core/spacing.dart';
import '../domain/inbox_item.dart';

/// What a row or peek shows, worked out once by the view.
class InboxRowData {
  const InboxRowData({required this.item, required this.title, required this.project, required this.age});
  final InboxItem item;
  final String title;

  /// The project's name; null for a row with no project.
  final String? project;
  final String age;

  /// Line 2: the project as quiet text (unless [withProject] is false), what kind of
  /// attention, then the daemon's context.
  String line2({bool withProject = true}) => [
        if (withProject && project != null) project!,
        inboxKindShort(item.kind),
        if (inboxContextText(item).isNotEmpty) inboxContextText(item),
      ].join(' · ');
}

/// The inline buttons of a row's primary action (proposal 79 U1b): Allow and Deny, Answer,
/// Approve, Merge or Raise. [onPrimary] gets `allow: false` for Deny.
List<Widget> inboxPrimaryButtons(InboxItem item, void Function(InboxPrimary p, {bool allow}) onPrimary) {
  final p = inboxPrimaryOf(item);
  if (p == null) return const [];
  // Tight padding keeps Allow and Deny side by side on a phone row.
  const dense = ButtonStyle(padding: WidgetStatePropertyAll(EdgeInsets.symmetric(horizontal: Spacing.md)));
  return switch (p) {
    InboxPrimary.allow => [
        FilledButton.tonal(style: dense, onPressed: () => onPrimary(p, allow: true), child: const Text('Allow')),
        OutlinedButton(style: dense, onPressed: () => onPrimary(p, allow: false), child: const Text('Deny')),
      ],
    _ => [
        FilledButton.tonal(
          style: dense,
          onPressed: () => onPrimary(p),
          child: Text(switch (p) {
            InboxPrimary.answer => 'Answer',
            InboxPrimary.approve => 'Approve',
            InboxPrimary.merge => 'Merge',
            _ => 'Raise',
          }),
        ),
      ],
  };
}

enum InboxMenu { open, done, hour, tomorrow }

/// One Inbox row: icon + title, then project, kind and context as one quiet line, age and
/// stack count; a Needs-you row adds its primary action on one line, in its own strip below
/// (proposal 84 L3: no pills). All target text is plain [Text].
class InboxRow extends StatelessWidget {
  const InboxRow({
    super.key,
    required this.data,
    required this.onTap,
    required this.onMenu,
    required this.onPrimary,
    this.selected = false,
    this.dimmed = false,
    this.showProject = true,
  });
  final InboxRowData data;
  final VoidCallback onTap;

  /// Null hides the menu (a snoozed row).
  final void Function(InboxMenu)? onMenu;
  final void Function(InboxPrimary p, {bool allow})? onPrimary;
  final bool selected;
  final bool dimmed;

  /// False when the Inbox is filtered to one project: the filter already names it.
  final bool showProject;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final item = data.item;
    final unread = item.isUnread && !dimmed;
    final muted = scheme.onSurfaceVariant;
    final buttons = onPrimary == null ? const <Widget>[] : inboxPrimaryButtons(item, onPrimary!);
    return Material(
      color: selected ? scheme.secondaryContainer : Colors.transparent,
      child: InkWell(
        key: ValueKey('inbox-${item.id}'),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(Spacing.lg, Spacing.sm, Spacing.xs, Spacing.sm),
          child: Column(
            children: [
              // With buttons below, this block is kept taller than their strip, so the row's centre
              // is always here: a tap meant to open the row can't land on Allow (proposal 84 L6).
              ConstrainedBox(
                constraints: BoxConstraints(minHeight: buttons.isEmpty ? 0 : kMinInteractiveDimension + Spacing.sm),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Padding(
                      padding: const EdgeInsets.only(top: 2),
                      child: Icon(inboxKindIcon(item), size: 20, color: unread ? scheme.error : muted, semanticLabel: inboxRowText(item)),
                    ),
                    const SizedBox(width: Spacing.md),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            data.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: theme.textTheme.bodyMedium?.copyWith(fontWeight: unread ? FontWeight.w700 : FontWeight.w400, color: dimmed ? muted : null),
                          ),
                          const SizedBox(height: 2),
                          Row(children: [
                            Expanded(child: Text(data.line2(withProject: showProject), maxLines: 1, overflow: TextOverflow.ellipsis, style: theme.textTheme.bodySmall?.copyWith(color: muted))),
                            if (item.count > 1) Text(' ×${item.count}', style: theme.textTheme.bodySmall?.copyWith(color: muted)),
                          ]),
                        ],
                      ),
                    ),
                    const SizedBox(width: Spacing.sm),
                    Padding(padding: const EdgeInsets.only(top: 2), child: Text(data.age, style: theme.textTheme.bodySmall)),
                    if (onMenu != null)
                      PopupMenuButton<InboxMenu>(
                        tooltip: 'Done or snooze',
                        padding: EdgeInsets.zero,
                        icon: const Icon(Icons.more_vert, size: 20),
                        onSelected: onMenu,
                        itemBuilder: (_) => const [
                          PopupMenuItem(value: InboxMenu.open, child: Text('Open')),
                          PopupMenuItem(value: InboxMenu.done, child: Text('Done')),
                          PopupMenuItem(value: InboxMenu.hour, child: Text('Snooze 1 hour')),
                          PopupMenuItem(value: InboxMenu.tomorrow, child: Text('Snooze until tomorrow 9:00')),
                        ],
                      )
                    else
                      const SizedBox(width: Spacing.sm),
                  ],
                ),
              ),
              // The action strip, lined up under the title (icon width + gap).
              if (buttons.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(left: 20 + Spacing.md, top: Spacing.sm),
                  child: Row(children: [
                    for (final (n, b) in buttons.indexed) ...[if (n > 0) const SizedBox(width: Spacing.sm), Flexible(child: b)],
                  ]),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

/// The peek: the whole row in place, with every action. The phone shows it in a bottom
/// sheet (tap, or Space on the desktop); the desktop's detail pane shows it beside the list.
class InboxPeek extends StatelessWidget {
  const InboxPeek({super.key, required this.data, required this.onMenu, required this.onPrimary});
  final InboxRowData data;
  final void Function(InboxMenu) onMenu;
  final void Function(InboxPrimary p, {bool allow}) onPrimary;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final item = data.item;
    final context0 = inboxContextText(item);
    final meta = [?data.project, inboxRowText(item), data.age, if (item.count > 1) '×${item.count}'].join(' · ');
    return Padding(
      key: ValueKey('peek-${item.id}'),
      padding: const EdgeInsets.all(Spacing.lg),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Icon(inboxKindIcon(item), color: theme.colorScheme.primary),
            const SizedBox(width: Spacing.sm),
            Expanded(child: Text(data.title, style: theme.textTheme.titleMedium)),
          ]),
          const SizedBox(height: Spacing.xs),
          Text(meta, style: theme.textTheme.bodySmall),
          if (context0.isNotEmpty) ...[
            const SizedBox(height: Spacing.md),
            Text(context0, style: theme.textTheme.bodyMedium),
          ],
          const SizedBox(height: Spacing.lg),
          Wrap(spacing: Spacing.sm, runSpacing: Spacing.sm, children: [
            ...inboxPrimaryButtons(item, onPrimary),
            OutlinedButton(onPressed: () => onMenu(InboxMenu.open), child: const Text('Open')),
            OutlinedButton(onPressed: () => onMenu(InboxMenu.done), child: const Text('Done')),
            OutlinedButton(onPressed: () => onMenu(InboxMenu.hour), child: const Text('Snooze 1 hour')),
            TextButton(onPressed: () => onMenu(InboxMenu.tomorrow), child: const Text('Until tomorrow')),
          ]),
        ],
      ),
    );
  }
}
