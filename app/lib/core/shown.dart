import 'package:flutter/material.dart';

/// For a page kept mounted while hidden (the desktop rail): [shown] says whether it is on
/// screen, so its polls can pause, and [onShown] runs each time it comes back, to refresh
/// behind the data it already shows.
mixin ShownAware<T extends StatefulWidget> on State<T> {
  bool shown = true;

  void onShown();

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final now = TickerMode.valuesOf(context).enabled;
    final back = now && !shown;
    shown = now;
    if (back) onShown();
  }
}
