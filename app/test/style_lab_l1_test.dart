// Proposal 84 L1: the A · Quiet tokens are the app theme, and widgets take
// colour, type size and radii from the theme instead of hard-coding them.
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/core/spacing.dart';
import 'package:vibemobile/core/theme.dart';
import 'package:vibemobile/features/runs/presentation/run_widgets.dart';

/// Files allowed to hold raw style values: the theme itself, and the terminal
/// and code editor, which draw their own mono/ANSI text.
bool _exempt(String path) =>
    path.endsWith('lib/core/theme.dart') ||
    path.endsWith('lib/core/spacing.dart') ||
    path.contains('lib/features/terminal/') ||
    path.contains('lib/features/editor/');

/// `file:line: text` for every [re] match in lib/ outside the exempt files.
List<String> _grep(RegExp re) => [
      for (final f in Directory('lib').listSync(recursive: true).whereType<File>().where((f) => f.path.endsWith('.dart')))
        if (!_exempt(f.path))
          for (final (i, line) in f.readAsLinesSync().indexed)
            if (re.hasMatch(line)) '${f.path}:${i + 1}: ${line.trim()}',
    ];

void main() {
  group('no hard-coded style outside the theme', () {
    // Colors.transparent is "no colour" (hidden ExpansionTile dividers, an
    // unselected border), not a colour choice, so it stays.
    test('no Colors.* except transparent', () {
      expect(_grep(RegExp(r'Colors\.(?!transparent\b)\w')), isEmpty);
    });

    test('no literal fontSize', () {
      // Relative sizes (markdown headings: body size × scale) are allowed.
      expect(_grep(RegExp(r'fontSize:\s*[0-9]')), isEmpty);
    });

    test('no Radii.* constants: radii come from AppTokens', () {
      expect(_grep(RegExp(r'\bRadii\.')), isEmpty);
    });

    test("never the bare 'monospace' family", () {
      expect(_grep(RegExp(r"'monospace'")), isEmpty);
    });
  });

  group('A · Quiet', () {
    for (final b in Brightness.values) {
      test('${b.name}: carries AppTokens + AppColors, blue seed kept', () {
        final t = AppTheme.quiet(b, FormFactor.phone);
        expect(t.extension<AppTokens>(), isNotNull);
        expect(t.extension<AppColors>(), isNotNull);
        expect(t.colorScheme.primary, ColorScheme.fromSeed(seedColor: const Color(0xFF4F9DDE), brightness: b).primary);
      });
    }

    test('dark surface is near-black and neutral', () {
      final s = AppTheme.quiet(Brightness.dark, FormFactor.phone).colorScheme.surface;
      final ch = [s.r, s.g, s.b];
      expect(HSLColor.fromColor(s).lightness, lessThan(.06));
      expect(ch.reduce((a, b) => a > b ? a : b) - ch.reduce((a, b) => a < b ? a : b), lessThan(.02));
    });

    test('cards are hairline outlined on the base surface', () {
      final t = AppTheme.quiet(Brightness.dark, FormFactor.phone);
      final shape = t.cardTheme.shape! as RoundedRectangleBorder;
      expect(t.cardTheme.color, t.colorScheme.surface);
      expect(shape.side.color, t.colorScheme.outlineVariant);
    });

    test('every Material text slot is one of the five styles', () {
      for (final f in FormFactor.values) {
        final t = AppTheme.quiet(Brightness.dark, f);
        final k = t.extension<AppTokens>()!;
        final scale = {
          for (final s in [k.title, k.heading, k.body, k.label]) (s.fontSize, s.fontWeight, s.height),
        };
        final tt = t.textTheme;
        final slots = [
          tt.displayLarge, tt.displayMedium, tt.displaySmall, tt.headlineLarge, tt.headlineMedium, tt.headlineSmall, //
          tt.titleLarge, tt.titleMedium, tt.titleSmall, tt.bodyLarge, tt.bodyMedium, tt.bodySmall,
          tt.labelLarge, tt.labelMedium, tt.labelSmall,
        ];
        for (final s in slots) {
          expect(scale, contains((s!.fontSize, s.fontWeight, s.height)), reason: '$f $s');
        }
      }
    });

    test('desktop: smaller radii, tighter density, shrink-wrapped targets', () {
      final phone = AppTheme.quiet(Brightness.dark, FormFactor.phone);
      final desk = AppTheme.quiet(Brightness.dark, FormFactor.desktop);
      final p = phone.extension<AppTokens>()!, d = desk.extension<AppTokens>()!;
      expect((p.radiusSm, p.radiusMd), (6, 10));
      expect((d.radiusSm, d.radiusMd), (4, 6));
      expect(desk.visualDensity.vertical, lessThan(phone.visualDensity.vertical));
      expect(phone.materialTapTargetSize, MaterialTapTargetSize.padded);
      expect(desk.materialTapTargetSize, MaterialTapTargetSize.shrinkWrap);
      expect(d.body.fontSize, lessThan(p.body.fontSize!));
    });

    test('form factor and Segoe UI follow the platform', () {
      debugDefaultTargetPlatformOverride = TargetPlatform.windows;
      try {
        expect(AppTheme.formFactor, FormFactor.desktop);
        expect(AppTheme.dark.extension<AppTokens>()!.body.fontFamily, 'Segoe UI');
      } finally {
        debugDefaultTargetPlatformOverride = TargetPlatform.android;
      }
      expect(AppTheme.formFactor, FormFactor.phone);
      expect(AppTheme.dark.extension<AppTokens>()!.body.fontFamily, isNull); // platform default (Roboto)
      debugDefaultTargetPlatformOverride = null;
    });
  });

  group('classic', () {
    for (final b in Brightness.values) {
      test('${b.name}: the pre-L1 look, with classic tokens', () {
        final t = AppTheme.classic(b);
        final k = t.extension<AppTokens>()!;
        expect(t.colorScheme, ColorScheme.fromSeed(seedColor: const Color(0xFF4F9DDE), brightness: b));
        expect(t.cardTheme.color, t.colorScheme.surfaceContainerHighest);
        expect((t.cardTheme.shape! as RoundedRectangleBorder).borderRadius, BorderRadius.circular(Radii.md));
        expect((k.radiusSm, k.radiusMd), (Radii.sm, Radii.md));
        expect((k.success, k.warning), (Colors.green, Colors.orange));
      });
    }
  });

  testWidgets('widgets read radii and status roles from the theme', (t) async {
    final theme = AppTheme.quiet(Brightness.dark, FormFactor.desktop);
    await t.pumpWidget(MaterialApp(theme: theme, home: const Scaffold(body: StateChip('failed'))));
    final box = t.widget<Container>(find.descendant(of: find.byType(StateChip), matching: find.byType(Container)));
    final deco = box.decoration! as BoxDecoration;
    expect(deco.borderRadius, BorderRadius.circular(4));
    expect(t.widget<Text>(find.text('failed')).style?.color, theme.extension<AppTokens>()!.failed);
  });

  testWidgets('a theme without AppTokens falls back to classic values', (t) async {
    late AppTokens k;
    await t.pumpWidget(MaterialApp(home: Builder(builder: (c) {
      k = AppTokens.of(c);
      return const SizedBox();
    })));
    expect((k.radiusSm, k.radiusMd), (Radii.sm, Radii.md));
  });
}
