import 'dart:ui' show lerpDouble;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import 'spacing.dart';

/// Phone (Android) or desktop (Windows/Linux/macOS). Picks radii, density and
/// the sans family (proposal 84 L1).
enum FormFactor { phone, desktop }

/// App theme — a Material 3 scheme tuned for a dev/terminal tool. Dark is the
/// default (see theme_controller.dart). The xterm terminal renders its own ANSI
/// colors and is left untouched.
///
/// [dark]/[light] are the "Quiet" look (proposal 84 L1, owner pick A): neutral
/// near-black surfaces, the blue seed only on actions and live state, hairline
/// cards, a 5-style type scale ([AppTokens]) and per-form-factor radii and
/// density. [classic] is the look before L1, kept for side-by-side comparison.
class AppTheme {
  AppTheme._();

  static const _seed = Color(0xFF4F9DDE); // calm blue accent

  /// Bundled monospace family — terminal, tool output, code, session IDs.
  /// See app/DESIGN.md §3. Never use the bare 'monospace' string.
  static const String monoFontFamily = 'JetBrainsMono';

  /// `MaterialApp.builder`: cap toast width on wide screens so it reads as a
  /// toast, not a bar. The theme alone can't, it doesn't know the screen size.
  static Widget capToastWidth(BuildContext context, Widget? child) {
    const max = 440.0;
    if (MediaQuery.sizeOf(context).width < max + 2 * Spacing.lg) return child!;
    final theme = Theme.of(context);
    return Theme(data: theme.copyWith(snackBarTheme: theme.snackBarTheme.copyWith(width: max)), child: child!);
  }

  /// Desktop on Windows/Linux/macOS, else phone. Reads [defaultTargetPlatform]
  /// so tests can override it.
  static FormFactor get formFactor => switch (defaultTargetPlatform) {
        TargetPlatform.windows || TargetPlatform.linux || TargetPlatform.macOS => FormFactor.desktop,
        _ => FormFactor.phone,
      };

  static ThemeData get dark => quiet(Brightness.dark);
  static ThemeData get light => quiet(Brightness.light);

  /// The pre-L1 theme (seeded M3, filled cards, Material type), light or dark.
  static ThemeData classic(Brightness brightness) {
    final scheme = ColorScheme.fromSeed(seedColor: _seed, brightness: brightness);
    final base = ThemeData(
      useMaterial3: true,
      colorScheme: scheme,
      scaffoldBackgroundColor: scheme.surface,
      appBarTheme: AppBarTheme(
        backgroundColor: scheme.surface,
        foregroundColor: scheme.onSurface,
        centerTitle: false,
        elevation: 0,
        scrolledUnderElevation: 2,
      ),
      cardTheme: CardThemeData(
        elevation: 0,
        color: scheme.surfaceContainerHighest,
        clipBehavior: Clip.antiAlias,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(Radii.md)),
      ),
      chipTheme: ChipThemeData(side: BorderSide(color: scheme.outlineVariant)),
      inputDecorationTheme: const InputDecorationTheme(border: OutlineInputBorder(), isDense: true),
      listTileTheme: const ListTileThemeData(visualDensity: VisualDensity.compact),
    );
    // Toasts ("Copied", errors): a floating card on the surface tint, not the
    // default full-width inverse bar. Width is capped per screen by [capToastWidth].
    return base.copyWith(
      snackBarTheme: SnackBarThemeData(
        behavior: SnackBarBehavior.floating,
        backgroundColor: scheme.surfaceContainerHigh,
        contentTextStyle: base.textTheme.bodyMedium?.copyWith(color: scheme.onSurface),
        actionTextColor: scheme.primary,
        closeIconColor: scheme.onSurfaceVariant,
        elevation: 1,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(Radii.md),
          side: BorderSide(color: scheme.outlineVariant),
        ),
        insetPadding: const EdgeInsets.fromLTRB(Spacing.lg, 0, Spacing.lg, Spacing.lg),
      ),
      extensions: [AppColors.fromScheme(scheme), AppTokens.classic(base)],
    );
  }

  /// A · Quiet. [f] defaults to [formFactor].
  static ThemeData quiet(Brightness brightness, [FormFactor? f]) {
    final desktop = (f ?? formFactor) == FormFactor.desktop;
    final dark = brightness == Brightness.dark;
    // Accents from the normal seeded scheme; surfaces from its neutral variant,
    // shifted one step darker so the base reads near-black.
    final accent = ColorScheme.fromSeed(seedColor: _seed, brightness: brightness);
    final n = ColorScheme.fromSeed(seedColor: _seed, brightness: brightness, dynamicSchemeVariant: DynamicSchemeVariant.neutral);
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
    // Segoe UI on Windows; elsewhere the platform default (Roboto on Android).
    final sans = defaultTargetPlatform == TargetPlatform.windows ? 'Segoe UI' : null;
    final sm = desktop ? 4.0 : 6.0;
    final md = desktop ? 6.0 : 10.0;
    // Phone: standard density, because compact shrinks the 48 dp touch target Android asks for (L6).
    final density = desktop ? const VisualDensity(horizontal: -3, vertical: -3) : VisualDensity.standard;
    final smR = BorderRadius.circular(sm);
    final mdR = BorderRadius.circular(md);
    final tokens = AppTokens(
      title: TextStyle(fontFamily: sans, fontSize: desktop ? 18 : 20, height: 1.25, fontWeight: FontWeight.w600, letterSpacing: -.2),
      heading: TextStyle(fontFamily: sans, fontSize: desktop ? 13 : 14, height: 1.3, fontWeight: FontWeight.w500, letterSpacing: 0),
      body: TextStyle(fontFamily: sans, fontSize: desktop ? 13 : 14, height: 1.45, fontWeight: FontWeight.w400, letterSpacing: 0),
      label: TextStyle(fontFamily: sans, fontSize: desktop ? 11 : 12, height: 1.3, fontWeight: FontWeight.w400, letterSpacing: .1),
      mono: TextStyle(fontFamily: monoFontFamily, fontSize: desktop ? 12 : 12.5, height: 1.4),
      radiusSm: sm,
      radiusMd: md,
      running: scheme.primary,
      needsYou: scheme.tertiary,
      done: scheme.outline,
      failed: scheme.error,
      success: dark ? const Color(0xFF6CC48A) : const Color(0xFF2E7D32),
      warning: dark ? const Color(0xFFE5A54B) : const Color(0xFF9A5B00),
      onScrim: const Color(0xFFFFFFFF),
    );
    final base = ThemeData(
      useMaterial3: true,
      colorScheme: scheme,
      fontFamily: sans,
      visualDensity: density,
      materialTapTargetSize: desktop ? MaterialTapTargetSize.shrinkWrap : MaterialTapTargetSize.padded,
    );
    final type = tokens.apply(base.textTheme);
    // Component text styles stand in for Material defaults, which do not inherit. Matching their
    // `inherit` lets a Compare flip interpolate between the looks (a mismatch throws mid-animation).
    TextStyle comp(TextStyle s, Color color) => s.copyWith(inherit: false, color: color);
    return base.copyWith(
      scaffoldBackgroundColor: scheme.surface,
      textTheme: type,
      appBarTheme: AppBarTheme(
        backgroundColor: scheme.surface,
        foregroundColor: scheme.onSurface,
        centerTitle: false,
        elevation: 0,
        scrolledUnderElevation: 0,
        toolbarHeight: desktop ? 48 : 56,
        titleTextStyle: comp(tokens.title, scheme.onSurface),
        shape: Border(bottom: BorderSide(color: scheme.outlineVariant.withValues(alpha: .5))),
      ),
      // Hairline-outlined cards on the base surface instead of filled ones.
      cardTheme: CardThemeData(
        elevation: 0,
        margin: EdgeInsets.all(desktop ? 4 : 6),
        color: scheme.surface,
        clipBehavior: Clip.antiAlias,
        shape: RoundedRectangleBorder(borderRadius: mdR, side: BorderSide(color: scheme.outlineVariant)),
      ),
      chipTheme: ChipThemeData(
        side: BorderSide(color: scheme.outlineVariant),
        shape: RoundedRectangleBorder(borderRadius: smR),
        labelStyle: comp(tokens.label, scheme.onSurfaceVariant),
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
        titleTextStyle: comp(tokens.heading, scheme.onSurface),
        subtitleTextStyle: comp(tokens.label, scheme.onSurfaceVariant),
      ),
      navigationBarTheme: NavigationBarThemeData(
        backgroundColor: scheme.surfaceContainer,
        indicatorShape: RoundedRectangleBorder(borderRadius: smR),
        labelTextStyle: WidgetStatePropertyAll(comp(tokens.label, scheme.onSurfaceVariant)),
      ),
      navigationRailTheme: NavigationRailThemeData(
        backgroundColor: scheme.surfaceContainerLow,
        indicatorShape: RoundedRectangleBorder(borderRadius: smR),
        minWidth: desktop ? 64 : 72,
        selectedLabelTextStyle: comp(tokens.label, scheme.onSurface),
        unselectedLabelTextStyle: comp(tokens.label, scheme.onSurfaceVariant),
      ),
      tabBarTheme: TabBarThemeData(labelStyle: tokens.heading.copyWith(inherit: false), unselectedLabelStyle: tokens.heading.copyWith(inherit: false)),
      dividerTheme: DividerThemeData(color: scheme.outlineVariant.withValues(alpha: .6), space: 1, thickness: 1),
      popupMenuTheme: PopupMenuThemeData(shape: RoundedRectangleBorder(borderRadius: smR)),
      dialogTheme: DialogThemeData(shape: RoundedRectangleBorder(borderRadius: mdR)),
      // Toasts: a floating hairline card, width capped per screen by [capToastWidth].
      snackBarTheme: SnackBarThemeData(
        behavior: SnackBarBehavior.floating,
        backgroundColor: scheme.surfaceContainerHigh,
        contentTextStyle: type.bodyMedium?.copyWith(color: scheme.onSurface),
        actionTextColor: scheme.primary,
        closeIconColor: scheme.onSurfaceVariant,
        elevation: 1,
        shape: RoundedRectangleBorder(borderRadius: mdR, side: BorderSide(color: scheme.outlineVariant)),
        insetPadding: const EdgeInsets.fromLTRB(Spacing.lg, 0, Spacing.lg, Spacing.lg),
      ),
      extensions: [AppColors.fromScheme(scheme), tokens],
    );
  }
}

/// Design tokens that follow the theme — see app/DESIGN.md §3, §5, §2.
/// Read via [AppTokens.of]; a theme without the extension (a bare test
/// `ThemeData`) gets [AppTokens.classic] values.
///
/// - Type: five styles. Every Material text slot maps onto one ([apply]);
///   [mono] has no slot and is read from here.
/// - Shape: [radiusSm] (chips, bubbles, code blocks, pills), [radiusMd] (cards,
///   avatars).
/// - Status roles: [running], [needsYou], [done], [failed], plus [success]
///   (tests passed, merged, diff additions) and [warning] (quota close to the
///   limit). [onScrim] is the foreground over a photo's black scrim.
@immutable
class AppTokens extends ThemeExtension<AppTokens> {
  const AppTokens({
    required this.title,
    required this.heading,
    required this.body,
    required this.label,
    required this.mono,
    required this.radiusSm,
    required this.radiusMd,
    required this.running,
    required this.needsYou,
    required this.done,
    required this.failed,
    required this.success,
    required this.warning,
    required this.onScrim,
  });

  /// The pre-L1 values, taken from [t]'s Material type and scheme.
  factory AppTokens.classic(ThemeData t) {
    final s = t.colorScheme;
    final tt = t.textTheme;
    return AppTokens(
      title: tt.titleLarge!,
      heading: tt.titleSmall!,
      body: tt.bodyMedium!,
      label: tt.labelSmall!,
      mono: const TextStyle(fontFamily: AppTheme.monoFontFamily, fontSize: 12),
      radiusSm: Radii.sm,
      radiusMd: Radii.md,
      running: s.primary,
      needsYou: s.tertiary,
      done: s.outline,
      failed: s.error,
      success: Colors.green,
      warning: Colors.orange,
      onScrim: Colors.white,
    );
  }

  static AppTokens of(BuildContext context) {
    final t = Theme.of(context);
    return t.extension<AppTokens>() ?? AppTokens.classic(t);
  }

  final TextStyle title; // screen + app bar titles
  final TextStyle heading; // section headers, row titles, buttons
  final TextStyle body; // chat text, descriptions
  final TextStyle label; // metadata, timestamps, chips, nav labels
  final TextStyle mono; // code, tool output, ids
  final double radiusSm, radiusMd;
  final Color running, needsYou, done, failed, success, warning, onScrim;

  /// [base] with every slot merged onto one of the five styles.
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

  @override
  AppTokens copyWith() => this;

  @override
  AppTokens lerp(ThemeExtension<AppTokens>? other, double t) {
    if (other is! AppTokens) return this;
    return AppTokens(
      title: TextStyle.lerp(title, other.title, t)!,
      heading: TextStyle.lerp(heading, other.heading, t)!,
      body: TextStyle.lerp(body, other.body, t)!,
      label: TextStyle.lerp(label, other.label, t)!,
      mono: TextStyle.lerp(mono, other.mono, t)!,
      radiusSm: lerpDouble(radiusSm, other.radiusSm, t)!,
      radiusMd: lerpDouble(radiusMd, other.radiusMd, t)!,
      running: Color.lerp(running, other.running, t)!,
      needsYou: Color.lerp(needsYou, other.needsYou, t)!,
      done: Color.lerp(done, other.done, t)!,
      failed: Color.lerp(failed, other.failed, t)!,
      success: Color.lerp(success, other.success, t)!,
      warning: Color.lerp(warning, other.warning, t)!,
      onScrim: Color.lerp(onScrim, other.onScrim, t)!,
    );
  }
}

/// Named connection-state colors — see app/DESIGN.md §2.
/// Read via `Theme.of(context).extension<AppColors>()!`. Live = no banner
/// (render transparent); the tokens below cover the non-live states.
@immutable
class AppColors extends ThemeExtension<AppColors> {
  const AppColors({
    required this.connConnecting,
    required this.connReconnecting,
    required this.connEnded,
    required this.connAuthFailed,
  });

  final Color connConnecting;
  final Color connReconnecting;
  final Color connEnded;
  final Color connAuthFailed;

  factory AppColors.fromScheme(ColorScheme s) => AppColors(
        connConnecting: s.secondaryContainer,
        connReconnecting: s.tertiaryContainer,
        connEnded: s.surfaceContainerHighest,
        connAuthFailed: s.errorContainer,
      );

  @override
  AppColors copyWith({
    Color? connConnecting,
    Color? connReconnecting,
    Color? connEnded,
    Color? connAuthFailed,
  }) =>
      AppColors(
        connConnecting: connConnecting ?? this.connConnecting,
        connReconnecting: connReconnecting ?? this.connReconnecting,
        connEnded: connEnded ?? this.connEnded,
        connAuthFailed: connAuthFailed ?? this.connAuthFailed,
      );

  @override
  AppColors lerp(ThemeExtension<AppColors>? other, double t) {
    if (other is! AppColors) return this;
    return AppColors(
      connConnecting: Color.lerp(connConnecting, other.connConnecting, t)!,
      connReconnecting: Color.lerp(connReconnecting, other.connReconnecting, t)!,
      connEnded: Color.lerp(connEnded, other.connEnded, t)!,
      connAuthFailed: Color.lerp(connAuthFailed, other.connAuthFailed, t)!,
    );
  }
}
