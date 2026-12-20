import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../../core/spacing.dart';
import '../../../core/theme.dart';
import '../domain/limited_markdown.dart';
import '../domain/punycode.dart';

/// Ticket text, rendered with the limited markdown of [parseLimitedMarkdown] (75 G6).
/// Links are text spans; a tap asks first, showing the full URL.
class LimitedMarkdown extends StatefulWidget {
  const LimitedMarkdown(this.text, {super.key, this.style, this.onOpenUrl = confirmAndOpenUrl});
  final String text;
  final TextStyle? style;

  /// Called with a tapped http/https URL. Tests inject a recorder.
  final Future<void> Function(BuildContext context, String url) onOpenUrl;

  @override
  State<LimitedMarkdown> createState() => _LimitedMarkdownState();
}

class _LimitedMarkdownState extends State<LimitedMarkdown> {
  final _recognizers = <TapGestureRecognizer>[];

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

  List<InlineSpan> _spans(List<MdSpan> spans, TextStyle base, ColorScheme scheme) => [
        for (final s in spans)
          TextSpan(
            text: s.text,
            style: base.copyWith(
              fontWeight: s.bold ? FontWeight.bold : null,
              fontStyle: s.italic ? FontStyle.italic : null,
              fontFamily: s.code ? AppTheme.monoFontFamily : null,
              backgroundColor: s.code ? scheme.surfaceContainerHighest : null,
              color: s.url != null ? scheme.primary : null,
              decoration: s.url != null ? TextDecoration.underline : null,
            ),
            recognizer: s.url == null ? null : _linkTap(s.url!),
          ),
      ];

  TapGestureRecognizer _linkTap(String url) {
    final r = TapGestureRecognizer()..onTap = () => widget.onOpenUrl(context, url);
    _recognizers.add(r);
    return r;
  }

  @override
  Widget build(BuildContext context) {
    _disposeRecognizers();
    final theme = Theme.of(context);
    final base = widget.style ?? theme.textTheme.bodyMedium ?? const TextStyle();
    final blocks = parseLimitedMarkdownCached(widget.text); // parsed once per text, not on every build
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        for (final b in blocks)
          Padding(
            padding: const EdgeInsets.only(bottom: Spacing.xs),
            child: switch (b) {
              MdParagraph(:final spans) => Text.rich(TextSpan(children: _spans(spans, base, theme.colorScheme))),
              MdCodeBlock(:final text) => Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(Spacing.sm),
                  decoration: BoxDecoration(color: theme.colorScheme.surfaceContainerHighest, borderRadius: BorderRadius.circular(AppTokens.of(context).radiusSm)),
                  child: SelectableText(text, style: base.copyWith(fontFamily: AppTheme.monoFontFamily)),
                ),
              MdList(:final ordered, :final items) => Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    for (var i = 0; i < items.length; i++)
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          SizedBox(width: 24, child: Text(ordered ? '${i + 1}.' : '•', style: base)),
                          Expanded(child: Text.rich(TextSpan(children: _spans(items[i], base, theme.colorScheme)))),
                        ],
                      ),
                  ],
                ),
            },
          ),
      ],
    );
  }
}

/// Ask before opening: the dialog shows the whole URL. Only http/https ever reach the
/// browser, in an external app (never inside this one).
Future<void> confirmAndOpenUrl(BuildContext context, String url) async {
  if (!isTappableUrl(url)) return;
  final host = lookalikeHost(url); // non-null: the host has non-ASCII characters; this is its xn-- form
  final ok = await showDialog<bool>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: const Text('Open this link?'),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SelectableText(url),
          if (host != null) ...[
            const SizedBox(height: Spacing.md),
            SelectableText('Host: $host'),
            const SizedBox(height: Spacing.xs),
            Text(
              'This address uses non-Latin characters and may imitate another site.',
              style: TextStyle(color: Theme.of(ctx).colorScheme.error),
            ),
          ],
        ],
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
        FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Open')),
      ],
    ),
  );
  if (ok == true) await launchUrl(Uri.parse(url), mode: LaunchMode.externalApplication);
}
