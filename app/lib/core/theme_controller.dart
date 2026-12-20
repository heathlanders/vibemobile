import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _kThemeMode = 'theme_mode';

/// Persisted light/dark choice. Defaults to dark; loads the saved value
/// asynchronously and flips `toggle()` writes it back.
class ThemeModeNotifier extends Notifier<ThemeMode> {
  @override
  ThemeMode build() {
    _load();
    return ThemeMode.dark;
  }

  Future<void> _load() async {
    final prefs = await SharedPreferences.getInstance();
    final saved = prefs.getString(_kThemeMode);
    if (saved != null) {
      state = ThemeMode.values.firstWhere((m) => m.name == saved, orElse: () => ThemeMode.dark);
    }
  }

  Future<void> toggle() async {
    state = state == ThemeMode.dark ? ThemeMode.light : ThemeMode.dark;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kThemeMode, state.name);
  }
}

final themeModeProvider = NotifierProvider<ThemeModeNotifier, ThemeMode>(ThemeModeNotifier.new);

/// Lab build (proposal 84): `--dart-define=VIBE_LAB=true`. Turns off the
/// self-updater and shows the "Compare: classic theme" switch. A provider so
/// tests can override it.
final labBuildProvider = Provider<bool>((ref) => const bool.fromEnvironment('VIBE_LAB'));

const _kClassicTheme = 'lab_classic_theme';

/// Lab-only: show [AppTheme.classic] instead of the new look. Persisted.
class ClassicThemeNotifier extends Notifier<bool> {
  @override
  bool build() {
    _load();
    return false;
  }

  Future<void> _load() async {
    final prefs = await SharedPreferences.getInstance();
    state = prefs.getBool(_kClassicTheme) ?? state;
  }

  Future<void> set(bool v) async {
    state = v;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_kClassicTheme, v);
  }
}

final classicThemeProvider = NotifierProvider<ClassicThemeNotifier, bool>(ClassicThemeNotifier.new);

/// True when the app should render [AppTheme.classic]: lab build with Compare on.
final useClassicThemeProvider = Provider<bool>((ref) => ref.watch(labBuildProvider) && ref.watch(classicThemeProvider));
