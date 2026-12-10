import 'dart:async';

import 'package:flutter/widgets.dart';

import 'ui/target.dart';

/// Interaction backend used by [UiDriver].
///
/// The default backend injects real pointer/key events. In integration tests
/// you can install a harness backed by a WidgetTester (see
/// `widget_tester_harness.dart`) to get finder-based interaction and
/// `pumpAndSettle` semantics.
abstract class UiHarness {
  Future<void> tap(UiTarget target);
  Future<void> longPress(UiTarget target, Duration duration);
  Future<void> drag(UiTarget target, Offset delta);
  Future<void> scroll(UiTarget? target, Offset delta, UiTarget? untilVisible);
  Future<void> enterText(UiTarget? target, String text, {bool submit});
  Future<void> pressKey(String key);
  Future<void> pumpAndSettle();
}
