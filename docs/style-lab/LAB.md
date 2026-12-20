# The lab build (proposal 84)

A second copy of VibeMobile, built from `ui/style-lab`, that installs **beside** the real
app so new looks can be tried for a few days. It is never released: `scripts/release.sh`,
`/dl/` and `main` are not involved.

What makes a build a lab build:
- `--dart-define=VIBE_LAB=true` (both platforms). This
  - turns the self-updater off (no launch/hourly checks; "Check for updates" says
    "Updates are off in the lab build"), so the lab never replaces itself or the real app;
  - adds **Settings › Appearance › Compare: classic theme**. On = the look before the
    restyle (`AppTheme.classic`), off = the new look (`AppTheme.light/dark`, A · Quiet).
    The choice is saved. A flip rebuilds the app and lands on the home screen (Flutter
    cannot animate between the two looks' text styles).
- Android only: the `lab` product flavor: id `com.vibemobile.vibemobile.lab`, launcher
  name "VibeMobile Lab", debug-signed.

The default build is unchanged: the `lab` flavor is only defined when a Gradle task with
"Lab" in its name runs (`assembleLabDebug`), so `flutter build apk --release` (what
`release.sh` runs) still sees no flavors, the same id, name and release signing.

## Android

Build (from `app/`, on the `ui/style-lab` branch):

```sh
flutter build apk --flavor lab --debug --dart-define=VIBE_LAB=true
```

Output: `app/build/app/outputs/flutter-apk/app-lab-debug.apk` (about 160 MB; debug).

Check it (optional):

```sh
aapt2 dump badging build/app/outputs/flutter-apk/app-lab-debug.apk | grep -E "^package|application-label"
# package: name='com.vibemobile.vibemobile.lab' ...  application-label:'VibeMobile Lab'
```

Install: `adb install -r build/app/outputs/flutter-apk/app-lab-debug.apk`, or copy the APK
to the phone and open it (allow "install unknown apps" for the file manager once). It shows
up as "VibeMobile Lab" next to "vibemobile"; neither touches the other's data.

Run straight from the box with a phone attached:

```sh
flutter run --flavor lab --dart-define=VIBE_LAB=true
```

**No push notifications in the lab.** FCM is tied to a Firebase app registered for the real
package id, so the lab build skips the google-services step and push init fails soft. To get
push too, register `com.vibemobile.vibemobile.lab` in the Firebase project and drop its
`google-services.json` in `app/android/app/src/lab/`, then remove the skip in
`app/android/app/build.gradle.kts`.

## Windows

Build on a Windows PC with Flutter (from `app\`, on the `ui/style-lab` branch), one line:

```powershell
flutter build windows --release --dart-define=VIBE_LAB=true; Compress-Archive -Force -Path build\windows\x64\runner\Release\* -DestinationPath vibemobile-lab-windows.zip
```

Install: unzip into its **own** folder, never the real app's (`%LOCALAPPDATA%\VibeMobile`):

```powershell
Expand-Archive -Force vibemobile-lab-windows.zip "$env:LOCALAPPDATA\VibeMobileLab"; & "$env:LOCALAPPDATA\VibeMobileLab\vibemobile.exe"
```

The `release-windows` CI workflow builds without the dart-define, so its zip is a normal
build, not a lab build; don't use it for the lab.

**Caveat:** on Windows the lab exe has the same product name as the real app, so it shares
its saved settings and pairing. It is the same device to the server, and signing out in one
signs out the other. The Compare switch is saved in those shared settings too, but the real
app ignores it.

## Pairing as its own device (Android)

The lab app starts unpaired. In the real app (or the desktop), **Settings › Paired devices ›
Pair a new device**, then enter or scan the code in VibeMobile Lab. It appears in the device list
as a separate device and can be revoked on its own.

## Uninstall

- Android: long-press "VibeMobile Lab" › App info › Uninstall, or
  `adb uninstall com.vibemobile.vibemobile.lab`. Then revoke it under **Settings › Paired
  devices** in the real app.
- Windows: close it and delete `%LOCALAPPDATA%\VibeMobileLab`. Settings and pairing are
  shared with the real app (see the caveat), so there is nothing else to remove.
