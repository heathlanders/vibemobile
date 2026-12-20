// Proposal 84 L0: candidate looks for the style lab, test-only. Nothing here is
// used by the real app; app/lib/core/theme.dart stays the shipped theme.
//
// Each direction is a ThemeData plus a small token set: 5 text styles, status
// colour roles, 2 radii and a density, built per form factor (phone = Android,
// desktop = Windows: Segoe UI, smaller radii, tighter density).
import 'package:flutter/material.dart';
import 'package:vibemobile/core/theme.dart';

const _seed = Color(0xFF4F9DDE); // the shipped seed (owner: keep the blue)
const _mono = AppTheme.monoFontFamily;

enum FormFactor { phone, desktop }

/// The five text styles. Every Material text slot maps onto one of these, so
/// the real widgets (which use many slots) collapse to five looks.
class LabType {
  const LabType({required this.title, required this.heading, required this.body, required this.label, required this.mono});
  final TextStyle title; // screen + app bar titles
  final TextStyle heading; // section headers, row titles, buttons
  final TextStyle body; // chat text, descriptions
  final TextStyle label; // metadata, timestamps, chips, nav labels
  final TextStyle mono; // code, tool output, ids

  TextTheme apply(TextTheme base) => base.copyWith(
        displayLarge: base.displayLarge!.merge(title),
        displayMedium: base.displayMedium!.merge(title),
        displaySmall: base.displaySmall!.merge(title),
        headlineLarge: base.headlineLarge!.merge(title),
        headlineMedium: base.headlineMedium!.merge(title),
        headlineSmall: base.headlineSmall!.merge(title),
        titleLarge: base.titleLarge!.merge(title),
        titleMedium: base.titleMedium!.merge(heading),
        titleSmall: base.titleSmall!.merge(heading),
        labelLarge: base.labelLarge!.merge(heading),
        bodyLarge: base.bodyLarge!.merge(body),
        bodyMedium: base.bodyMedium!.merge(body),
        bodySmall: base.bodySmall!.merge(label),
        labelMedium: base.labelMedium!.merge(label),
        labelSmall: base.labelSmall!.merge(label),
      );
}

/// Tokens a lab widget (status strip, Live Update mock) reads from the theme.
/// In L1 this would become the one ThemeExtension next to AppColors.
@immutable
class LabTokens extends ThemeExtension<LabTokens> {
  const LabTokens({
    required this.text,
    required this.radiusSm,
    required this.radiusMd,
    required this.running,
    required this.needsYou,
    required this.done,
    required this.failed,
    required this.stripBg,
  });

  final LabType text;
  final double radiusSm, radiusMd;
  // Status colour roles (replace the 26 inline `Colors.*` in L1).
  final Color running, needsYou, done, failed, stripBg;

  @override
  LabTokens copyWith() => this;

  @override
  LabTokens lerp(ThemeExtension<LabTokens>? other, double t) => t < .5 ? this : (other as LabTokens? ?? this);
}

/// One candidate look.
class Direction {
  const Direction(this.dir, this.name, this.build);
  final String dir; // docs/style-lab/L0/<dir>/
  final String name;
  final ThemeData Function(FormFactor) build;
}

final directions = <Direction>[
  Direction('00-current', 'Current (baseline)', _current),
  Direction('a-quiet', 'A · Quiet', _quiet),
  Direction('b-blocks', 'B · Blocks', _blocks),
  Direction('c-soft', 'C · Soft', _soft),
];

String _sans(FormFactor f) => f == FormFactor.desktop ? 'Segoe UI' : 'Roboto';

LabTokens _statusRoles(ColorScheme s, LabType type, double sm, double md, {Color? stripBg}) => LabTokens(
      text: type,
      radiusSm: sm,
      radiusMd: md,
      running: s.primary,
      needsYou: s.tertiary,
      done: s.outline,
      failed: s.error,
      stripBg: stripBg ?? s.surfaceContainerLow,
    );

/// Shared component wiring: every direction differs only in its inputs.
ThemeData _theme({
  required ColorScheme scheme,
  required FormFactor f,
  required LabType type,
  required double sm,
  required double md,
  required VisualDensity density,
  required bool outlinedCards,
  Color? stripBg,
}) {
  final desktop = f == FormFactor.desktop;
  final smR = BorderRadius.circular(sm);
  final mdR = BorderRadius.circular(md);
  final base = ThemeData(
    useMaterial3: true,
    colorScheme: scheme,
    fontFamily: _sans(f),
    visualDensity: density,
    materialTapTargetSize: desktop ? MaterialTapTargetSize.shrinkWrap : MaterialTapTargetSize.padded,
  );
  return base.copyWith(
    scaffoldBackgroundColor: scheme.surface,
    textTheme: type.apply(base.textTheme),
    appBarTheme: AppBarTheme(
      backgroundColor: scheme.surface,
      foregroundColor: scheme.onSurface,
      centerTitle: false,
      elevation: 0,
      scrolledUnderElevation: 0,
      toolbarHeight: desktop ? 48 : 56,
      titleTextStyle: type.title.copyWith(color: scheme.onSurface),
      shape: Border(bottom: BorderSide(color: scheme.outlineVariant.withValues(alpha: .5))),
    ),
    cardTheme: CardThemeData(
      elevation: 0,
      margin: EdgeInsets.all(desktop ? 4 : 6),
      color: outlinedCards ? scheme.surface : scheme.surfaceContainerHigh,
      clipBehavior: Clip.antiAlias,
      shape: RoundedRectangleBorder(
        borderRadius: mdR,
        side: outlinedCards ? BorderSide(color: scheme.outlineVariant) : BorderSide.none,
      ),
    ),
    chipTheme: ChipThemeData(
      side: BorderSide(color: scheme.outlineVariant),
      shape: RoundedRectangleBorder(borderRadius: smR),
      labelStyle: type.label.copyWith(color: scheme.onSurfaceVariant),
      padding: EdgeInsets.symmetric(horizontal: desktop ? 4 : 6),
    ),
    inputDecorationTheme: InputDecorationTheme(
      border: OutlineInputBorder(borderRadius: mdR),
      enabledBorder: OutlineInputBorder(borderRadius: mdR, borderSide: BorderSide(color: scheme.outlineVariant)),
      isDense: true,
    ),
    filledButtonTheme: FilledButtonThemeData(style: FilledButton.styleFrom(shape: RoundedRectangleBorder(borderRadius: smR))),
    outlinedButtonTheme: OutlinedButtonThemeData(style: OutlinedButton.styleFrom(shape: RoundedRectangleBorder(borderRadius: smR))),
    textButtonTheme: TextButtonThemeData(style: TextButton.styleFrom(shape: RoundedRectangleBorder(borderRadius: smR))),
    segmentedButtonTheme: SegmentedButtonThemeData(
      style: SegmentedButton.styleFrom(shape: RoundedRectangleBorder(borderRadius: smR)),
    ),
    listTileTheme: ListTileThemeData(
      visualDensity: density,
      dense: desktop,
      shape: RoundedRectangleBorder(borderRadius: smR),
      titleTextStyle: type.heading.copyWith(color: scheme.onSurface),
      subtitleTextStyle: type.label.copyWith(color: scheme.onSurfaceVariant),
    ),
    navigationBarTheme: NavigationBarThemeData(
      backgroundColor: scheme.surfaceContainer,
      indicatorShape: RoundedRectangleBorder(borderRadius: smR),
      labelTextStyle: WidgetStatePropertyAll(type.label.copyWith(color: scheme.onSurfaceVariant)),
    ),
    navigationRailTheme: NavigationRailThemeData(
      backgroundColor: scheme.surfaceContainerLow,
      indicatorShape: RoundedRectangleBorder(borderRadius: smR),
      minWidth: desktop ? 64 : 72,
      selectedLabelTextStyle: type.label.copyWith(color: scheme.onSurface),
      unselectedLabelTextStyle: type.label.copyWith(color: scheme.onSurfaceVariant),
    ),
    tabBarTheme: TabBarThemeData(labelStyle: type.heading, unselectedLabelStyle: type.heading),
    dividerTheme: DividerThemeData(color: scheme.outlineVariant.withValues(alpha: .6), space: 1, thickness: 1),
    popupMenuTheme: PopupMenuThemeData(shape: RoundedRectangleBorder(borderRadius: smR)),
    dialogTheme: DialogThemeData(shape: RoundedRectangleBorder(borderRadius: mdR)),
    snackBarTheme: SnackBarThemeData(
      behavior: SnackBarBehavior.floating,
      backgroundColor: scheme.surfaceContainerHigh,
      shape: RoundedRectangleBorder(borderRadius: smR, side: BorderSide(color: scheme.outlineVariant)),
    ),
    extensions: [AppColors.fromScheme(scheme), _statusRoles(scheme, type, sm, md, stripBg: stripBg)],
  );
}

/// The shipped theme, untouched, plus lab tokens derived from it so the status
/// strip mock can draw on the baseline too.
ThemeData _current(FormFactor f) {
  final t = AppTheme.classic(Brightness.dark); // the pre-L1 look (proposal 84 L1)
  final tt = t.textTheme;
  final type = LabType(
    title: tt.titleLarge!,
    heading: tt.titleSmall!,
    body: tt.bodyMedium!,
    label: tt.labelSmall!,
    mono: const TextStyle(fontFamily: _mono, fontSize: 12),
  );
  return t.copyWith(extensions: [...t.extensions.values, _statusRoles(t.colorScheme, type, 8, 14)]);
}

/// A · Quiet (Linear): neutral near-black surfaces, the blue only on actions
/// and live state, hairline borders instead of filled cards.
ThemeData _quiet(FormFactor f) {
  final d = f == FormFactor.desktop;
  final accent = ColorScheme.fromSeed(seedColor: _seed, brightness: Brightness.dark);
  final n = ColorScheme.fromSeed(seedColor: _seed, brightness: Brightness.dark, dynamicSchemeVariant: DynamicSchemeVariant.neutral);
  final scheme = accent.copyWith(
    surface: n.surfaceContainerLowest,
    surfaceContainerLowest: n.surfaceContainerLowest,
    surfaceContainerLow: n.surface,
    surfaceContainer: n.surfaceContainerLow,
    surfaceContainerHigh: n.surfaceContainer,
    surfaceContainerHighest: n.surfaceContainerHigh,
    onSurfaceVariant: n.onSurfaceVariant,
    outlineVariant: n.outlineVariant,
    secondaryContainer: n.surfaceContainerHighest,
    onSecondaryContainer: n.onSurface,
  );
  final sans = _sans(f);
  return _theme(
    scheme: scheme,
    f: f,
    type: LabType(
      title: TextStyle(fontFamily: sans, fontSize: d ? 18 : 20, height: 1.25, fontWeight: FontWeight.w600, letterSpacing: -.2),
      heading: TextStyle(fontFamily: sans, fontSize: d ? 13 : 14, height: 1.3, fontWeight: FontWeight.w500, letterSpacing: 0),
      body: TextStyle(fontFamily: sans, fontSize: d ? 13 : 14, height: 1.45, fontWeight: FontWeight.w400, letterSpacing: 0),
      label: TextStyle(fontFamily: sans, fontSize: d ? 11 : 12, height: 1.3, fontWeight: FontWeight.w400, letterSpacing: .1),
      mono: TextStyle(fontFamily: _mono, fontSize: d ? 12 : 12.5, height: 1.4),
    ),
    sm: d ? 4 : 6,
    md: d ? 6 : 10,
    density: d ? const VisualDensity(horizontal: -3, vertical: -3) : VisualDensity.compact,
    outlinedCards: true,
  );
}

/// B · Blocks (Warp): terminal-forward. Mono for titles, headers and labels,
/// sans only for prose; square corners; output as bordered blocks.
ThemeData _blocks(FormFactor f) {
  final d = f == FormFactor.desktop;
  final n = ColorScheme.fromSeed(seedColor: _seed, brightness: Brightness.dark, dynamicSchemeVariant: DynamicSchemeVariant.neutral);
  final scheme = ColorScheme.fromSeed(seedColor: _seed, brightness: Brightness.dark).copyWith(
    surface: n.surfaceContainerLowest,
    surfaceContainerLow: n.surfaceContainerLowest,
    surfaceContainer: n.surface,
    surfaceContainerHigh: n.surfaceContainerLow,
    surfaceContainerHighest: n.surfaceContainer,
    outlineVariant: n.outlineVariant,
  );
  final sans = _sans(f);
  return _theme(
    scheme: scheme,
    f: f,
    type: LabType(
      title: TextStyle(fontFamily: _mono, fontSize: d ? 15 : 16, height: 1.3, fontWeight: FontWeight.w700, letterSpacing: 0),
      heading: TextStyle(fontFamily: _mono, fontSize: d ? 12.5 : 13, height: 1.3, fontWeight: FontWeight.w700, letterSpacing: 0),
      body: TextStyle(fontFamily: sans, fontSize: d ? 13 : 14, height: 1.45, fontWeight: FontWeight.w400, letterSpacing: 0),
      label: TextStyle(fontFamily: _mono, fontSize: d ? 10.5 : 11, height: 1.3, fontWeight: FontWeight.w400, letterSpacing: 0),
      mono: TextStyle(fontFamily: _mono, fontSize: d ? 12 : 12.5, height: 1.4),
    ),
    sm: 2,
    md: d ? 2 : 4,
    density: d ? const VisualDensity(horizontal: -4, vertical: -4) : const VisualDensity(horizontal: -2, vertical: -3),
    outlinedCards: true,
    stripBg: scheme.surfaceContainerLowest,
  );
}

/// C · Soft (Claude app): layered blue-tinted surfaces, larger titles, rounder
/// shapes and roomier phone rows; desktop still tightens per the owner's answer.
ThemeData _soft(FormFactor f) {
  final d = f == FormFactor.desktop;
  final scheme = ColorScheme.fromSeed(seedColor: _seed, brightness: Brightness.dark, dynamicSchemeVariant: DynamicSchemeVariant.fidelity);
  final sans = _sans(f);
  return _theme(
    scheme: scheme,
    f: f,
    type: LabType(
      title: TextStyle(fontFamily: sans, fontSize: d ? 20 : 24, height: 1.2, fontWeight: FontWeight.w600, letterSpacing: -.3),
      heading: TextStyle(fontFamily: sans, fontSize: d ? 14 : 15, height: 1.3, fontWeight: FontWeight.w600, letterSpacing: 0),
      body: TextStyle(fontFamily: sans, fontSize: d ? 14 : 15, height: 1.5, fontWeight: FontWeight.w400, letterSpacing: 0),
      label: TextStyle(fontFamily: sans, fontSize: d ? 11.5 : 12.5, height: 1.3, fontWeight: FontWeight.w500, letterSpacing: .2),
      mono: TextStyle(fontFamily: _mono, fontSize: d ? 12.5 : 13, height: 1.45),
    ),
    sm: d ? 6 : 12,
    md: d ? 8 : 20,
    density: d ? VisualDensity.compact : VisualDensity.standard,
    outlinedCards: false,
  );
}
