import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';

import '../../../core/providers.dart';
import '../../../core/spacing.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../sessions/domain/session.dart';
import '../data/attachment_saver.dart';
import '../data/discord_admin_api.dart';
import '../data/ticket_api.dart';
import '../domain/limited_markdown.dart';
import '../domain/ticket.dart';
import 'limited_markdown_view.dart';
import 'ticket_actions.dart';

/// One ticket (proposal 75): header, summary, original post, timeline, attachments. All text
/// is Discord text: cleaned of invisible characters and shown with limited markdown only.
class TicketDetailScreen extends StatefulWidget {
  const TicketDetailScreen({super.key, required this.creds, required this.ticketId, this.api, this.members});
  final Creds creds;
  final int ticketId;

  /// Tests inject fakes; the app builds them from [creds].
  final TicketApi? api;

  /// user id -> role, when the host already has it; else fetched from the project's Discord admin route.
  final Map<String, String>? members;

  @override
  State<TicketDetailScreen> createState() => _TicketDetailScreenState();
}

class _TicketDetailScreenState extends State<TicketDetailScreen> {
  late final TicketApi _api = widget.api ?? TicketApi(dioFor(widget.creds));
  late Future<(TicketDetail?, Map<String, String>)> _future = _load();

  Future<(TicketDetail?, Map<String, String>)> _load() async {
    final d = await _api.get(widget.ticketId);
    if (d == null) return (null, const <String, String>{});
    var roles = widget.members;
    if (roles == null) {
      try {
        final (_, members) = await DiscordAdminApi(dioFor(widget.creds)).get(d.projectId);
        roles = {for (final m in members) m.user: m.role};
      } catch (_) {
        roles = const {}; // labels fall back to "Discord user …1234"
      }
    }
    return (d, roles);
  }

  void _openTicket(int id) => Navigator.of(context).push(sharedAxisRoute(TicketDetailScreen(creds: widget.creds, ticketId: id, api: widget.api, members: widget.members)));

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Ticket')),
      body: FutureBuilder<(TicketDetail?, Map<String, String>)>(
        future: _future,
        builder: (context, snap) {
          if (snap.connectionState == ConnectionState.waiting) return const SkeletonList();
          if (snap.hasError) return ErrorBody(message: '${snap.error}'.replaceFirst('Exception: ', ''));
          final (d, roles) = snap.data!;
          if (d == null) return const EmptyState(icon: Icons.search_off_outlined, title: 'Ticket not found', hint: 'It may have been removed.');
          return RefreshIndicator(
            onRefresh: () async => setState(() {
              _future = _load();
            }),
            child: _Body(
              detail: d,
              roles: roles,
              api: _api,
              creds: widget.creds,
              onOpenTicket: _openTicket,
              onChanged: () => setState(() {
                _future = _load();
              }),
            ),
          );
        },
      ),
    );
  }
}

class _Body extends StatelessWidget {
  const _Body({required this.detail, required this.roles, required this.api, required this.creds, required this.onOpenTicket, required this.onChanged});
  final TicketDetail detail;
  final Map<String, String> roles;
  final TicketApi api;
  final Creds creds;
  final void Function(int id) onOpenTicket;
  final VoidCallback onChanged;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final r = detail.row;
    final byId = {for (final a in detail.attachments) a.id: a};
    final original = stripHidden(detail.text).trim();
    final head = <Widget>[
        Text('#${r.number}  ${r.title.isEmpty ? 'Untitled' : r.title}', style: theme.textTheme.titleLarge),
        const SizedBox(height: Spacing.sm),
        Wrap(
          spacing: Spacing.sm,
          runSpacing: Spacing.xs,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Chip(label: Text(ticketTypeLabel(r.type))),
            Chip(label: Text(ticketStateLabel(r.state, stillBroken: r.stillBroken))),
            if (detail.built && r.state == 'in_progress') const Chip(avatar: Icon(Icons.build_circle_outlined, size: 16), label: Text('Built, awaiting your review')),
            Text(relativeAge(r.createdAt), style: theme.textTheme.bodySmall),
            if (r.mergedInto != null)
              ActionChip(
                avatar: const Icon(Icons.call_merge, size: 16),
                label: Text('Merged into #${r.mergedInto}'),
                onPressed: detail.mergedIntoId == null ? null : () => onOpenTicket(detail.mergedIntoId!),
              ),
          ],
        ),
        TicketActions(creds: creds, detail: detail, api: api, onChanged: onChanged),
        if (detail.summary.trim().isNotEmpty) ...[
          const SizedBox(height: Spacing.lg),
          Text('Summary', style: theme.textTheme.labelLarge),
          const SizedBox(height: Spacing.xs),
          LimitedMarkdown(detail.summary),
        ],
        const SizedBox(height: Spacing.lg),
        Text('Original post · ${ticketAuthorLabel(detail.author, roles)}', style: theme.textTheme.labelLarge),
        const SizedBox(height: Spacing.xs),
        if (original.isEmpty) Text('(empty)', style: theme.textTheme.bodySmall) else LimitedMarkdown(original),
        const SizedBox(height: Spacing.lg),
        Text('Timeline', style: theme.textTheme.labelLarge),
        const Divider(),
        if (detail.hasMore) Padding(padding: const EdgeInsets.only(bottom: Spacing.sm), child: Text('Showing the latest events only.', style: theme.textTheme.bodySmall)),
        if (detail.events.isEmpty) Text('Nothing yet.', style: theme.textTheme.bodySmall),
    ];
    // The timeline is built lazily, so an image is only fetched once its row is on screen.
    return ListView.builder(
      padding: const EdgeInsets.all(Spacing.lg),
      itemCount: head.length + detail.events.length,
      itemBuilder: (context, i) {
        if (i < head.length) return head[i];
        final e = detail.events[i - head.length];
        return _EventTile(
          key: ValueKey(e.id),
          event: e,
          label: ticketAuthorLabel(e.author, roles),
          files: [for (final f in e.files) ?byId[f]],
          ticketId: r.id,
          api: api,
        );
      },
    );
  }
}

class _EventTile extends StatelessWidget {
  const _EventTile({super.key, required this.event, required this.label, required this.files, required this.ticketId, required this.api});
  final TicketEvent event;
  final String label;
  final List<TicketAttachment> files;
  final int ticketId;
  final TicketApi api;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final when = relativeAge(event.createdAt);
    final text = event.text ?? '';
    final (head, Widget? body) = switch (event.kind) {
      'state' => ('$label ${ticketStateEventText(event.text)}', null),
      'merge' => ('$label · merge', Text(cleanLine(text))),
      'note' => ('$label · note', text.isEmpty ? null : LimitedMarkdown(text)),
      'outbox' => ('Reply sent from VibeMobile', text.isEmpty ? null : LimitedMarkdown(text)),
      _ => (label, text.isEmpty ? null : LimitedMarkdown(text)),
    };
    final quiet = event.kind == 'state';
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: Spacing.xs),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('$head · $when', style: quiet ? theme.textTheme.bodySmall : theme.textTheme.labelMedium),
          if (body != null) Padding(padding: const EdgeInsets.only(top: Spacing.xs), child: body),
          for (final a in files) Padding(padding: const EdgeInsets.only(top: Spacing.sm), child: AttachmentView(attachment: a, ticketId: ticketId, api: api)),
        ],
      ),
    );
  }
}

/// Images over [_inlineMax] bytes are not decoded in the list; they download like any file.
const _inlineMax = 8 * 1024 * 1024;

/// Largest image shown inline: 16 megapixels and 8192 on either side. A small file can declare
/// enormous dimensions and decode to gigabytes, so the size is read from the header first.
const inlineMaxPixels = 16 * 1000 * 1000;
const inlineMaxSide = 8192;

bool inlineImageAllowed(int width, int height) =>
    width > 0 && height > 0 && width <= inlineMaxSide && height <= inlineMaxSide && width * height <= inlineMaxPixels;

/// Pixel size of an encoded image from its header, without decoding the bitmap. Null when it
/// cannot be read (not an image the engine knows).
Future<(int, int)?> readImageSize(Uint8List bytes) async {
  ui.ImmutableBuffer? buffer;
  ui.ImageDescriptor? descriptor;
  try {
    buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
    descriptor = await ui.ImageDescriptor.encoded(buffer);
    return (descriptor.width, descriptor.height);
  } catch (_) {
    return null;
  } finally {
    descriptor?.dispose();
    buffer?.dispose();
  }
}

/// The image's bytes if it may be shown inline, else null (the Download row stands in).
Future<Uint8List?> _inlineBytes(Future<Uint8List> fetch) async {
  final bytes = await fetch;
  final size = await readImageSize(bytes);
  return size != null && inlineImageAllowed(size.$1, size.$2) ? bytes : null;
}

/// An image attachment is fetched with the bearer token and shown inline; any other file is
/// a name and a Download action. Nothing is ever opened or launched.
class AttachmentView extends StatefulWidget {
  const AttachmentView({super.key, required this.attachment, required this.ticketId, required this.api});
  final TicketAttachment attachment;
  final int ticketId;
  final TicketApi api;

  @override
  State<AttachmentView> createState() => _AttachmentViewState();
}

class _AttachmentViewState extends State<AttachmentView> {
  // Created at the first build of this row: with the lazy timeline, only rows on screen fetch.
  late final Future<Uint8List?>? _bytes = widget.attachment.isImage && widget.attachment.size <= _inlineMax
      ? _inlineBytes(widget.api.attachment(widget.ticketId, widget.attachment.id))
      : null;
  bool _saving = false;

  Future<void> _download() async {
    final messenger = ScaffoldMessenger.of(context);
    setState(() => _saving = true);
    try {
      final bytes = await widget.api.attachment(widget.ticketId, widget.attachment.id);
      final file = await saveTicketFile(widget.attachment.name, bytes);
      messenger.showSnackBar(SnackBar(content: Text('Saved to ${file.path}')));
    } catch (_) {
      messenger.showSnackBar(const SnackBar(content: Text('Could not download the file.')));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final a = widget.attachment;
    final name = safeFileName(a.name);
    final file = Row(
      children: [
        const Icon(Icons.attach_file, size: 18),
        const SizedBox(width: Spacing.xs),
        Expanded(child: Text('$name · ${_size(a.size)}', overflow: TextOverflow.ellipsis)),
        TextButton.icon(
          icon: _saving ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.download, size: 18),
          label: const Text('Download'),
          onPressed: _saving ? null : _download,
        ),
      ],
    );
    final bytes = _bytes;
    if (bytes == null) return file;
    return FutureBuilder<Uint8List?>(
      future: bytes,
      builder: (context, snap) {
        if (snap.connectionState == ConnectionState.done && snap.data == null) return file; // too large to decode, or not an image
        if (snap.hasData) {
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              ConstrainedBox(
                constraints: const BoxConstraints(maxHeight: 320),
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(Radii.sm),
                  // Decoded at display width, so a huge image cannot blow up memory.
                  child: Image(
                    image: ResizeImage(MemoryImage(snap.data!), width: 800, height: 800, policy: ResizeImagePolicy.fit),
                    fit: BoxFit.contain,
                    errorBuilder: (_, _, _) => file,
                  ),
                ),
              ),
              file,
            ],
          );
        }
        if (snap.hasError) return file;
        return const SkeletonBox(height: 120, radius: Radii.sm);
      },
    );
  }
}

String _size(int b) => b >= 1024 * 1024 ? '${(b / 1048576).toStringAsFixed(1)} MB' : b >= 1024 ? '${(b / 1024).round()} KB' : '$b B';
