import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../../core/spacing.dart';
import '../../../core/theme.dart';
import '../domain/markdown.dart';

/// Assistant text rendered as markdown (see domain/markdown.dart for the subset).
/// Links open in the external browser, never in-app (same rule as [LinkifiedText]).
/// [trailing] (the streaming cursor) is appended to the last text block.
class MarkdownText extends StatefulWidget {
  const MarkdownText(this.text, {super.key, this.trailing, this.onOpenFile});
  final String text;
  final InlineSpan? trailing;

  /// Opens a file reference in the app (proposal 48). Null = file references are not linkified.
  final void Function(String path, int? line)? onOpenFile;

  @override
  State<MarkdownText> createState() => _MarkdownTextState();
}

class _MarkdownTextState extends State<MarkdownText> {
  final _recognizers = <TapGestureRecognizer>[];
  String? _parsedFor;
  List<MdBlock> _blocks = const [];

  // The finished tree for [_builtFor]: returning the same instance lets Flutter skip the
  // whole message when only something else in the chat changed.
  Widget? _built;
  (String, ThemeData, bool)? _builtFor;

  void _disposeRecognizers() {
    for (final r in _recognizers) {
      r.dispose();
    }
    _recognizers.clear();
  }

  @override
  void dispose() {
    _disposeRecognizers();
    super.dispose();
  }

  List<InlineSpan> _spans(String text, ThemeData theme, {TextStyle? base}) {
    final out = <InlineSpan>[];
    for (final r in parseInline(text, fileRefs: widget.onOpenFile != null)) {
      var style = base ?? const TextStyle();
      if (r.bold) style = style.copyWith(fontWeight: FontWeight.w700);
      if (r.italic) style = style.copyWith(fontStyle: FontStyle.italic);
      if (r.code) {
        style = style.copyWith(
          fontFamily: AppTheme.monoFontFamily,
          fontSize: (style.fontSize ?? 14) * 0.9,
          backgroundColor: theme.colorScheme.surfaceContainerHigh,
        );
      }
      GestureRecognizer? rec;
      if (r.url != null) {
        style = style.copyWith(color: theme.colorScheme.primary, decoration: TextDecoration.underline);
        final uri = Uri.tryParse(r.url!);
        final t = TapGestureRecognizer()
          ..onTap = uri == null ? null : () => launchUrl(uri, mode: LaunchMode.externalApplication);
        _recognizers.add(t);
        rec = t;
      } else if (r.file != null && widget.onOpenFile != null) {
        final f = r.file!;
        style = style.copyWith(color: theme.colorScheme.primary, decoration: TextDecoration.underline);
        final t = TapGestureRecognizer()..onTap = () => widget.onOpenFile!(f.path, f.line);
        _recognizers.add(t);
        rec = t;
      }
      out.add(TextSpan(text: r.text, style: style, recognizer: rec));
    }
    return out;
  }

  Widget _rich(String text, ThemeData theme, InlineSpan? trailing, {TextStyle? base}) {
    final spans = _spans(text, theme, base: base);
    if (trailing != null) spans.add(trailing);
    return Text.rich(TextSpan(children: spans, style: base));
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final key = (widget.text, theme, widget.onOpenFile != null);
    if (widget.trailing == null && _builtFor == key) return _built!;
    _builtFor = null;
    _disposeRecognizers();
    if (_parsedFor != widget.text) {
      _blocks = parseMarkdown(widget.text);
      _parsedFor = widget.text;
    }
    final blocks = _blocks;
    if (blocks.isEmpty) {
      return widget.trailing == null ? const SizedBox.shrink() : Text.rich(TextSpan(children: [widget.trailing!]));
    }
    final children = <Widget>[];
    // Copy separators between the blocks that can be selected (a rule can't):
    // a blank line, or a single newline between list items.
    final selectable = [for (final b in blocks) if (b is! MdRule) b];
    String sep(int i) => i >= selectable.length
        ? ''
        : (selectable[i] is MdListItem && selectable[i - 1] is MdListItem ? '\n' : '\n\n');
    for (var i = 0; i < blocks.length; i++) {
      final last = i == blocks.length - 1;
      final cursor = last ? widget.trailing : null;
      final w = _block(blocks[i], theme, cursor);
      // Code/table/rule can't hold the cursor inline; put it under them.
      final needsOwnLine = last && cursor != null && (blocks[i] is MdCode || blocks[i] is MdTable || blocks[i] is MdRule);
      children.add(Padding(padding: EdgeInsets.only(top: i == 0 ? 0 : Spacing.sm), child: w));
      if (needsOwnLine) children.add(Text.rich(TextSpan(children: [cursor])));
    }
    final built = _Joined(
      separator: sep,
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: children),
    );
    if (widget.trailing == null) {
      _built = built;
      _builtFor = key;
    }
    return built;
  }

  Widget _block(MdBlock b, ThemeData theme, InlineSpan? cursor) {
    final body = theme.textTheme.bodyMedium;
    switch (b) {
      case MdParagraph():
        return _rich(b.text, theme, cursor);
      case MdHeading():
        final scale = switch (b.level) { 1 => 1.4, 2 => 1.25, 3 => 1.12, _ => 1.0 };
        return _rich(b.text, theme, cursor,
            base: TextStyle(fontWeight: FontWeight.w700, fontSize: (body?.fontSize ?? 14) * scale));
      case MdCode():
        return _CodeBlock(code: b.code, lang: b.lang, closed: b.closed);
      case MdListItem():
        final marker = b.number != null ? '${b.number}.' : (b.depth == 0 ? '•' : '◦');
        return Padding(
          padding: EdgeInsets.only(left: b.depth * 16.0),
          child: _Joined(
            separator: (_) => ' ',
            child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              SizedBox(width: 24, child: Text(marker)),
              Expanded(child: _rich(b.text, theme, cursor)),
            ]),
          ),
        );
      case MdQuote():
        return Container(
          padding: const EdgeInsets.only(left: Spacing.sm),
          decoration: BoxDecoration(border: Border(left: BorderSide(color: theme.colorScheme.outline, width: 3))),
          child: _rich(b.text, theme, cursor, base: TextStyle(color: theme.colorScheme.onSurfaceVariant)),
        );
      case MdRule():
        return const Divider(height: 1);
      case MdTable():
        return _table(b, theme);
    }
  }

  Widget _table(MdTable t, ThemeData theme) {
    final cols = t.header.length;
    TableRow row(List<String> cells, {bool head = false}) => TableRow(
          decoration: head ? BoxDecoration(color: theme.colorScheme.surfaceContainerHigh) : null,
          children: [
            for (var c = 0; c < cols; c++)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: Spacing.sm, vertical: 4),
                child: _rich(c < cells.length ? cells[c] : '', theme, null,
                    base: head ? const TextStyle(fontWeight: FontWeight.w700) : null),
              ),
          ],
        );
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: Table(
        defaultColumnWidth: const IntrinsicColumnWidth(),
        border: TableBorder.all(color: theme.colorScheme.outlineVariant),
        children: [row(t.header, head: true), for (final r in t.rows) row(r)],
      ),
    );
  }
}

class _CodeBlock extends StatelessWidget {
  const _CodeBlock({required this.code, required this.lang, required this.closed});
  final String code;
  final String lang;
  final bool closed;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Container(
      width: double.infinity,
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerLowest,
        borderRadius: BorderRadius.circular(Radii.sm),
        border: Border.all(color: theme.colorScheme.outlineVariant),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        // The header (language, copy button) isn't part of a copied selection.
        SelectionContainer.disabled(
          child: Padding(
            padding: const EdgeInsets.only(left: Spacing.sm),
            child: Row(children: [
              Expanded(child: Text(lang, style: theme.textTheme.labelSmall)),
              if (closed)
                IconButton(
                  tooltip: 'Copy code',
                  visualDensity: VisualDensity.compact,
                  iconSize: 16,
                  icon: const Icon(Icons.copy_outlined),
                  onPressed: () {
                    Clipboard.setData(ClipboardData(text: code));
                    ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Code copied')));
                  },
                )
              else
                const SizedBox(height: 28),
            ]),
          ),
        ),
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          padding: const EdgeInsets.fromLTRB(Spacing.sm, 0, Spacing.sm, Spacing.sm),
          child: Text(code, style: const TextStyle(fontFamily: AppTheme.monoFontFamily, fontSize: 12.5, height: 1.35)),
        ),
      ]),
    );
  }
}

/// Groups its selectable children into one selectable whose copied text joins
/// theirs with [separator] (called with the index of the later child), so
/// drag-select copy keeps the line breaks between blocks (proposal 06).
class _Joined extends StatefulWidget {
  const _Joined({required this.separator, required this.child});
  final String Function(int index) separator;
  final Widget child;

  @override
  State<_Joined> createState() => _JoinedState();
}

class _JoinedState extends State<_Joined> {
  late final _delegate = _JoinDelegate(this);

  @override
  void dispose() {
    _delegate.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => SelectionContainer(delegate: _delegate, child: widget.child);
}

class _JoinDelegate extends StaticSelectionContainerDelegate {
  _JoinDelegate(this._owner);
  final _JoinedState _owner;

  @override
  SelectedContent? getSelectedContent() {
    final buffer = StringBuffer();
    var any = false;
    for (var i = 0; i < selectables.length; i++) {
      final c = selectables[i].getSelectedContent();
      if (c == null) continue;
      if (any) buffer.write(_owner.widget.separator(i));
      buffer.write(c.plainText);
      any = true;
    }
    return any ? SelectedContent(plainText: buffer.toString()) : null;
  }
}
