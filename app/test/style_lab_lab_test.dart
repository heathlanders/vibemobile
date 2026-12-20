import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:vibemobile/core/providers.dart';
import 'package:vibemobile/core/theme.dart';
import 'package:vibemobile/core/theme_controller.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/settings/presentation/settings_screen.dart';
import 'package:vibemobile/features/update/data/update_api.dart';
import 'package:vibemobile/features/update/domain/update_info.dart';
import 'package:vibemobile/features/update/presentation/update_controller.dart';

const _compare = 'Compare: classic theme';

/// Settings inside a MaterialApp whose themes follow [useClassicThemeProvider],
/// keyed by it as main.dart does (a flip rebuilds rather than animates);
/// [lab] stands in for --dart-define=VIBE_LAB=true.
Widget _app({required bool lab}) => ProviderScope(
  overrides: [labBuildProvider.overrideWithValue(lab)],
  child: Consumer(
    builder: (context, ref, _) {
      final classic = ref.watch(useClassicThemeProvider);
      return MaterialApp(
        key: ValueKey(classic),
        theme: classic ? AppTheme.classic(Brightness.light) : AppTheme.light,
        darkTheme: classic ? AppTheme.classic(Brightness.dark) : AppTheme.dark,
        themeMode: ThemeMode.dark,
        home: const SettingsScreen(creds: Creds('http://x', 't')),
      );
    },
  ),
);

Color _scaffoldBg(WidgetTester t) => Theme.of(t.element(find.byType(SettingsScreen))).scaffoldBackgroundColor;

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  final quietBg = AppTheme.dark.scaffoldBackgroundColor;
  final classicBg = AppTheme.classic(Brightness.dark).scaffoldBackgroundColor;

  test('the two looks are distinguishable', () => expect(quietBg, isNot(classicBg)));

  testWidgets('no Compare switch without VIBE_LAB', (t) async {
    await t.pumpWidget(_app(lab: false));
    await t.pumpAndSettle();
    await t.scrollUntilVisible(find.text('Dark theme'), 200);
    expect(find.text(_compare), findsNothing);
    expect(_scaffoldBg(t), quietBg);
  });

  testWidgets('VIBE_LAB: Compare switch flips the theme live and persists', (t) async {
    await t.pumpWidget(_app(lab: true));
    await t.pumpAndSettle();
    await t.scrollUntilVisible(find.text(_compare), 200);
    expect(_scaffoldBg(t), quietBg);

    await t.tap(find.text(_compare));
    await t.pumpAndSettle();
    expect(_scaffoldBg(t), classicBg);
    expect((await SharedPreferences.getInstance()).getBool('lab_classic_theme'), isTrue);

    // The flip rebuilds the app, so the list starts at the top again.
    await t.scrollUntilVisible(find.text(_compare), 200);
    await t.tap(find.text(_compare));
    await t.pumpAndSettle();
    expect(_scaffoldBg(t), quietBg);
  });

  test('saved Compare pref is ignored outside the lab build', () async {
    SharedPreferences.setMockInitialValues({'lab_classic_theme': true});
    final c = ProviderContainer(overrides: [labBuildProvider.overrideWithValue(false)]);
    addTearDown(c.dispose);
    c.read(classicThemeProvider);
    await Future<void>.delayed(Duration.zero);
    expect(c.read(classicThemeProvider), isTrue);
    expect(c.read(useClassicThemeProvider), isFalse);
  });

  test('updater is off under VIBE_LAB: the release feed is never fetched', () async {
    final api = _CountingApi();
    final c = ProviderContainer(
      overrides: [
        labBuildProvider.overrideWithValue(true),
        credsProvider.overrideWith((ref) async => const Creds('http://x', 't')),
        updateApiProvider.overrideWithValue(api),
      ],
    );
    addTearDown(c.dispose);
    final u = c.read(updateProvider.notifier);
    await u.check();
    // Without the guard this would be "Update check failed: …" from the fetch path.
    expect(await u.checkNow(), 'Updates are off in the lab build');
    await u.install();
    expect(api.calls, 0);
    expect(c.read(updateProvider).info, isNull);
    expect(c.read(updateProvider).progress, isNull);
  });
}

class _CountingApi extends UpdateApi {
  int calls = 0;
  @override
  Future<UpdateInfo?> latest(String serverBaseUrl) async {
    calls++;
    return null;
  }
}
