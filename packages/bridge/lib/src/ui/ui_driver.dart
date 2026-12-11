import 'dart:async';

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';

import '../core/envelope.dart';
import '../core/registrar.dart';
import '../harness.dart';
import 'navigation_observer.dart';
import 'target.dart';

typedef RouteProvider = String? Function();
typedef NavigationHandler = Future<void> Function(String op, String? location, Map<String, dynamic>? arguments);

/// Drives the real UI of the running app: resolves targets in the element,
/// semantics and render trees and injects real pointer / key / text events.
///
/// When a [UiHarness] is installed (integration tests with a WidgetTester),
/// interaction is delegated to it instead.
class UiDriver {
  UiDriver({
    this.navigatorObserver,
    this.routeProvider,
    this.navigationHandler,
    this.harness,
    this.navigatorKey,
  });

  final FlutterBridgeNavigatorObserver? navigatorObserver;
  final RouteProvider? routeProvider;
  final NavigationHandler? navigationHandler;
  final UiHarness? harness;
  final GlobalKey<NavigatorState>? navigatorKey;

  int _nextPointer = 1;

  // ---------------------------------------------------------------------------
  // Target resolution
  // ---------------------------------------------------------------------------

  List<ResolvedTarget> resolve(UiTarget target, {bool allowEmpty = false}) {
    final matches = switch (target.by) {
      'offset' => _resolveOffset(target),
      'semantics' => _resolveSemantics(target),
      'inspectorId' => _resolveInspectorId(target),
      _ => _resolveWidget(target),
    };
    if (matches.isEmpty && !allowEmpty) {
      throw BridgeException(BridgeErrorCode.notFound, 'no widget matches ${target.describe()}');
    }
    if (matches.length > 1 && target.index == null && !allowEmpty) {
      throw BridgeException(
        BridgeErrorCode.targetAmbiguous,
        '${matches.length} widgets match ${target.describe()}; pass index or a more specific selector',
        <String, dynamic>{'candidates': ResolvedTarget.summarize(matches)},
      );
    }
    return matches;
  }

  ResolvedTarget resolveOne(UiTarget target) {
    final matches = resolve(target);
    final index = target.index ?? 0;
    if (index >= matches.length) {
      throw BridgeException(BridgeErrorCode.notFound, 'only ${matches.length} match(es) for ${target.describe()}, index $index requested');
    }
    return matches[index];
  }

  Iterable<Element> _walk() sync* {
    final root = WidgetsBinding.instance.rootElement;
    if (root == null) return;
    final queue = <Element>[root];
    while (queue.isNotEmpty) {
      final element = queue.removeLast();
      yield element;
      final children = <Element>[];
      element.visitChildren(children.add);
      queue.addAll(children);
    }
  }

  Rect? _rectOf(Element element) {
    final renderObject = element.renderObject;
    if (renderObject is! RenderBox || !renderObject.hasSize || !renderObject.attached) return null;
    final topLeft = renderObject.localToGlobal(Offset.zero);
    return topLeft & renderObject.size;
  }

  List<ResolvedTarget> _resolveWidget(UiTarget target) {
    final out = <ResolvedTarget>[];
    for (final element in _walk()) {
      final widget = element.widget;
      var matches = false;
      if (target.by == 'key') {
        final key = widget.key;
        matches = key != null &&
            ((key is ValueKey && key.value.toString() == target.value) ||
                key.toString().contains(target.value));
      } else if (target.by == 'text') {
        final text = _textOf(widget);
        matches = text != null && (target.exact ? text == target.value : text.contains(target.value));
      } else if (target.by == 'type') {
        final type = widget.runtimeType.toString();
        matches = target.exact ? type == target.value : type.toLowerCase().contains(target.value.toLowerCase());
      }
      if (!matches) continue;
      final rect = _rectOf(element);
      if (rect == null || rect.isEmpty) continue;
      // Text and its inner RichText share the same rect: keep the outermost.
      if (out.any((t) => (t.rect.center - rect.center).distance < 0.5 && t.rect.size == rect.size)) continue;
      out.add(ResolvedTarget(element: element, rect: rect, label: _describe(element)));
    }
    return out;
  }

  String? _textOf(Widget widget) {
    if (widget is Text) return widget.data ?? widget.textSpan?.toPlainText();
    if (widget is RichText) return widget.text.toPlainText();
    if (widget is EditableText) return widget.controller.text;
    if (widget is SelectableText) return widget.data;
    return null;
  }

  List<ResolvedTarget> _resolveOffset(UiTarget target) {
    final parts = target.value.split(',').map((p) => double.tryParse(p.trim())).toList();
    if (parts.length != 2 || parts[0] == null || parts[1] == null) {
      throw BridgeException(BridgeErrorCode.badRequest, "offset target must be 'x,y', got '${target.value}'");
    }
    final position = Offset(parts[0]!, parts[1]!);
    return <ResolvedTarget>[ResolvedTarget(rect: position & Size.zero, label: 'offset(${position.dx},${position.dy})')];
  }

  SemanticsNode? get rootSemanticsNode {
    for (final view in WidgetsBinding.instance.renderViews) {
      final node = view.owner?.semanticsOwner?.rootSemanticsNode;
      if (node != null) return node;
    }
    return null;
  }

  List<ResolvedTarget> _resolveSemantics(UiTarget target) {
    final root = rootSemanticsNode;
    if (root == null) {
      throw BridgeException(
        BridgeErrorCode.unsupported,
        'the semantics tree is not available (no accessibility enabled and no semantics built)',
      );
    }
    final out = <ResolvedTarget>[];
    void visit(SemanticsNode node, Matrix4 transform) {
      final local = node.transform;
      final accumulated = local == null ? transform : (transform.clone()..multiply(local));
      final label = node.label;
      final matches = label.isNotEmpty &&
          (target.exact ? label == target.value : label.contains(target.value));
      if (matches) {
        final rect = MatrixUtils.transformRect(accumulated, node.rect);
        out.add(ResolvedTarget(rect: rect, semanticsId: node.id, label: label));
      }
      node.visitChildren((child) {
        visit(child, accumulated);
        return true;
      });
    }

    visit(root, Matrix4.identity());
    return out;
  }

  List<ResolvedTarget> _resolveInspectorId(UiTarget target) {
    final service = WidgetInspectorService.instance;
    // ignore: invalid_use_of_protected_member
    final object = service.toObject(target.value, 'flutter_bridge');
    if (object is! Element) {
      throw BridgeException(
        BridgeErrorCode.notFound,
        "inspector id '${target.value}' does not refer to a live widget element",
      );
    }
    final rect = _rectOf(object);
    if (rect == null) {
      throw BridgeException(BridgeErrorCode.notFound, "inspector id '${target.value}' has no render box");
    }
    return <ResolvedTarget>[ResolvedTarget(element: object, rect: rect, label: _describe(object))];
  }

  String _describe(Element element) {
    final widget = element.widget;
    final text = _textOf(widget);
    return text == null ? widget.runtimeType.toString() : '${widget.runtimeType}("$text")';
  }

  /// Every text found in the subtree of a resolved target (used by flow
  /// `expect` steps to assert on visible content).
  List<String> textsUnder(ResolvedTarget target) {
    final element = target.element;
    if (element == null) return const <String>[];
    final texts = <String>[];
    void visit(Element e) {
      final text = _textOf(e.widget);
      if (text != null && text.isNotEmpty) texts.add(text);
      e.visitChildren(visit);
    }

    visit(element);
    return texts;
  }

  // ---------------------------------------------------------------------------
  // Pointer / keyboard injection
  // ---------------------------------------------------------------------------

  Future<void> _pointerSequence({
    required Offset start,
    required FutureOr<void> Function(int pointer) body,
  }) async {
    final binding = GestureBinding.instance;
    final pointer = _nextPointer++;
    const kind = PointerDeviceKind.touch;
    binding.handlePointerEvent(PointerAddedEvent(pointer: pointer, position: start, kind: kind));
    binding.handlePointerEvent(PointerDownEvent(pointer: pointer, position: start, kind: kind));
    try {
      await body(pointer);
    } finally {
      binding.handlePointerEvent(PointerRemovedEvent(pointer: pointer));
    }
  }

  Future<void> tap(Offset position) async {
    await _pointerSequence(start: position, body: (pointer) async {
      await Future<void>.delayed(const Duration(milliseconds: 60));
      GestureBinding.instance.handlePointerEvent(PointerUpEvent(pointer: pointer, position: position));
      await _settle();
    });
  }

  Future<void> longPress(Offset position, Duration duration) async {
    await _pointerSequence(start: position, body: (pointer) async {
      await Future<void>.delayed(duration);
      GestureBinding.instance.handlePointerEvent(PointerUpEvent(pointer: pointer, position: position));
      await _settle();
    });
  }

  Future<void> drag(Offset start, Offset delta, {Duration duration = const Duration(milliseconds: 300), int steps = 10}) async {
    await _pointerSequence(start: start, body: (pointer) async {
      for (var i = 1; i <= steps; i++) {
        await Future<void>.delayed(duration ~/ steps);
        GestureBinding.instance.handlePointerEvent(
          PointerMoveEvent(pointer: pointer, position: start + delta * (i / steps)),
        );
      }
      GestureBinding.instance.handlePointerEvent(PointerUpEvent(pointer: pointer, position: start + delta));
      await _settle();
    });
  }

  Future<void> scroll(Offset start, Offset delta) => drag(start, delta);

  Offset get screenCenter {
    final view = WidgetsBinding.instance.platformDispatcher.views.first;
    final size = view.physicalSize / view.devicePixelRatio;
    return size.center(Offset.zero);
  }

  Future<void> scrollUntilVisible(
    UiTarget? scrollable,
    Offset delta,
    UiTarget untilVisible, {
    Duration timeout = const Duration(seconds: 10),
  }) async {
    final start = scrollable == null ? screenCenter : resolveOne(scrollable).center;
    final deadline = DateTime.now().add(timeout);
    while (DateTime.now().isBefore(deadline)) {
      if (resolve(untilVisible, allowEmpty: true).isNotEmpty) return;
      await scroll(start, delta);
    }
    throw BridgeException(
      BridgeErrorCode.timeout,
      'scrollUntilVisible: ${untilVisible.describe()} not visible after ${timeout.inSeconds}s',
    );
  }

  SemanticsHandle? _semanticsHandle;

  /// Enables the semantics tree on demand (it is otherwise only built when an
  /// accessibility service is attached).
  Future<void> ensureSemantics() async {
    if (_semanticsHandle != null) return;
    if (rootSemanticsNode != null) return;
    _semanticsHandle = SemanticsBinding.instance.ensureSemantics();
    await Future<void>.delayed(const Duration(milliseconds: 100));
  }

  Future<void> prepare(UiTarget? target) async {
    if (target?.by == 'semantics') await ensureSemantics();
  }

  Future<ResolvedTarget> resolveOneAsync(UiTarget target) async {
    await prepare(target);
    return resolveOne(target);
  }

  Future<void> _settle() async {
    if (harness != null) return; // the harness pumps after each interaction
    await Future<void>.delayed(const Duration(milliseconds: 50));
  }

  Future<void> pressKey(String key) async {
    final spec = _keySpec(key);
    final keyboard = HardwareKeyboard.instance;
    final now = Duration(milliseconds: DateTime.now().millisecondsSinceEpoch);
    keyboard.handleKeyEvent(
      KeyDownEvent(physicalKey: spec.physical, logicalKey: spec.logical, character: spec.character, timeStamp: now),
    );
    keyboard.handleKeyEvent(
      KeyUpEvent(physicalKey: spec.physical, logicalKey: spec.logical, timeStamp: now + const Duration(milliseconds: 30)),
    );
    await _settle();
  }

  _KeySpec _keySpec(String key) {
    switch (key.toLowerCase()) {
      case 'enter':
        return _KeySpec(LogicalKeyboardKey.enter, PhysicalKeyboardKey.enter, '\n');
      case 'tab':
        return _KeySpec(LogicalKeyboardKey.tab, PhysicalKeyboardKey.tab, '\t');
      case 'escape':
        return _KeySpec(LogicalKeyboardKey.escape, PhysicalKeyboardKey.escape);
      case 'backspace':
        return _KeySpec(LogicalKeyboardKey.backspace, PhysicalKeyboardKey.backspace);
      case 'delete':
        return _KeySpec(LogicalKeyboardKey.delete, PhysicalKeyboardKey.delete);
      case 'arrowup':
        return _KeySpec(LogicalKeyboardKey.arrowUp, PhysicalKeyboardKey.arrowUp);
      case 'arrowdown':
        return _KeySpec(LogicalKeyboardKey.arrowDown, PhysicalKeyboardKey.arrowDown);
      case 'arrowleft':
        return _KeySpec(LogicalKeyboardKey.arrowLeft, PhysicalKeyboardKey.arrowLeft);
      case 'arrowright':
        return _KeySpec(LogicalKeyboardKey.arrowRight, PhysicalKeyboardKey.arrowRight);
      case 'space':
        return _KeySpec(LogicalKeyboardKey.space, PhysicalKeyboardKey.space, ' ');
      default:
        if (key.length == 1) {
          final logical = LogicalKeyboardKey(key.codeUnitAt(0));
          // No real USB HID code for arbitrary characters: derive a stable
          // pseudo-physical key from the character so down/up stay consistent.
          final physical = PhysicalKeyboardKey(key.codeUnitAt(0));
          return _KeySpec(logical, physical, key);
        }
        throw BridgeException(BridgeErrorCode.badRequest, "unknown key '$key'");
    }
  }

  EditableTextState? _editableIn(Element element) {
    EditableTextState? found;
    void visit(Element e) {
      if (found != null) return;
      if (e is StatefulElement && e.state is EditableTextState) {
        found = e.state as EditableTextState;
        return;
      }
      e.visitChildren(visit);
    }

    visit(element);
    return found;
  }

  EditableTextState? _focusedEditable() {
    for (final element in _walk()) {
      if (element is StatefulElement && element.state is EditableTextState) {
        final state = element.state as EditableTextState;
        if (state.widget.focusNode.hasFocus) return state;
      }
    }
    return null;
  }

  Future<void> enterText({UiTarget? target, required String text, bool submit = false}) async {
    final EditableTextState? editable;
    if (target != null) {
      await prepare(target);
      final resolved = resolveOne(target);
      final element = resolved.element;
      if (element == null) {
        throw BridgeException(BridgeErrorCode.notFound, 'enterText needs a widget target, got ${target.describe()}');
      }
      editable = _editableIn(element);
    } else {
      editable = _focusedEditable();
    }
    if (editable == null) {
      final resolved = target == null ? '' : ' for ${target.describe()}';
      throw BridgeException(BridgeErrorCode.notFound, 'no text field matches$resolved (and none has focus)');
    }
    // A programmatic update does not focus the field nor invoke onChanged;
    // do both explicitly so the app state sees exactly what a user typed.
    editable.widget.focusNode.requestFocus();
    editable.requestKeyboard();
    editable.updateEditingValue(TextEditingValue(text: text, selection: TextSelection.collapsed(offset: text.length)));
    editable.widget.onChanged?.call(text);
    if (submit) {
      // Enter as a hardware key inserts a newline; the text input action is
      // what finalizes the edit and calls onSubmitted.
      editable.performAction(TextInputAction.done);
    }
    await _settle();
  }

  // ---------------------------------------------------------------------------
  // Navigation / lifecycle
  // ---------------------------------------------------------------------------

  String? get currentRoute => routeProvider?.call() ?? navigatorObserver?.currentRoute;

  List<String> get routeStack => navigatorObserver?.stack ?? <String>[if (currentRoute != null) currentRoute!];

  Future<void> navigate(String op, String? location, Map<String, dynamic>? arguments) async {
    final handler = navigationHandler;
    if (handler != null) {
      await handler(op, location, arguments);
      await _settle();
      return;
    }
    if (op == 'pop') {
      final navigator = navigatorKey?.currentState;
      if (navigator == null) {
        throw BridgeException(
          BridgeErrorCode.unsupported,
          'ui.navigate requires a navigationHandler or a navigatorKey (pass one to FlutterBridge.init)',
        );
      }
      navigator.maybePop();
      await _settle();
      return;
    }
    throw BridgeException(
      BridgeErrorCode.unsupported,
      'ui.navigate "$op" requires a navigationHandler (e.g. go_router) passed to FlutterBridge.init',
    );
  }

  Map<String, dynamic> lifecycleInfo() {
    ThemeMode? themeMode;
    Locale? locale;
    Brightness? brightness;
    for (final element in _walk()) {
      final widget = element.widget;
      if (widget is MaterialApp) {
        themeMode = widget.themeMode;
        locale = widget.locale;
        brightness = widget.theme?.brightness;
        break;
      }
    }
    final dispatcher = WidgetsBinding.instance.platformDispatcher;
    return <String, dynamic>{
      'state': WidgetsBinding.instance.lifecycleState?.name ?? 'unknown',
      'locale': (locale ?? dispatcher.locale).toString(),
      'themeMode': themeMode?.name ?? 'system',
      'brightness': brightness?.name ?? dispatcher.platformBrightness.name,
    };
  }

  // ---------------------------------------------------------------------------
  // Ops
  // ---------------------------------------------------------------------------

  void registerOps(ExtensionRegistrar registrar, {required bool Function() allowInteract}) {
    void requireMode() {
      if (!allowInteract()) {
        throw BridgeException(BridgeErrorCode.disabled, 'UI interaction is only enabled in debug mode');
      }
    }

    registrar.register('ui.tap', (args) async {
      requireMode();
      final target = UiTarget.fromJson(args['target']);
      final resolved = await resolveOneAsync(target);
      await tapTarget(target, resolved);
      return <String, dynamic>{
        'tapped': target.toJson(),
        'rect': harness == null ? resolved.toJson()['rect'] : null,
        'via': harness == null ? 'pointer' : 'harness',
      };
    });

    registrar.register('ui.longPress', (args) async {
      requireMode();
      final target = UiTarget.fromJson(args['target']);
      final duration = Duration(milliseconds: (args['durationMs'] as int?) ?? 600);
      final resolved = await resolveOneAsync(target);
      await longPressTarget(target, resolved, duration);
      return <String, dynamic>{
        'pressed': target.toJson(),
        'durationMs': duration.inMilliseconds,
        'rect': harness == null ? resolved.toJson()['rect'] : null,
      };
    });

    registrar.register('ui.drag', (args) async {
      requireMode();
      final target = UiTarget.fromJson(args['target']);
      final delta = Offset((args['dx'] as num?)?.toDouble() ?? 0, (args['dy'] as num?)?.toDouble() ?? 0);
      final resolved = await resolveOneAsync(target);
      await dragTarget(target, resolved, delta);
      return <String, dynamic>{'dragged': target.toJson(), 'dx': delta.dx, 'dy': delta.dy};
    });

    registrar.register('ui.scroll', (args) async {
      requireMode();
      final target = args['target'] == null ? null : UiTarget.fromJson(args['target']);
      final untilVisible = args['untilVisible'] == null ? null : UiTarget.fromJson(args['untilVisible']);
      final delta = Offset((args['dx'] as num?)?.toDouble() ?? 0, (args['dy'] as num?)?.toDouble() ?? -300);
      await scrollTarget(target: target, delta: delta, untilVisible: untilVisible);
      return <String, dynamic>{'scrolled': <String, dynamic>{'dx': delta.dx, 'dy': delta.dy}};
    });

    registrar.register('ui.enterText', (args) async {
      requireMode();
      final text = args['text'];
      if (text is! String) throw BridgeException(BridgeErrorCode.badRequest, "missing string argument 'text'");
      final target = args['target'] == null ? null : UiTarget.fromJson(args['target']);
      final submit = args['submit'] as bool? ?? false;
      await enterTextTarget(target: target, text: text, submit: submit);
      return <String, dynamic>{'text': text, 'submitted': submit};
    });

    registrar.register('ui.pressKey', (args) async {
      requireMode();
      final key = args['key'];
      if (key is! String) throw BridgeException(BridgeErrorCode.badRequest, "missing string argument 'key'");
      await pressKeyTarget(key);
      return <String, dynamic>{'key': key};
    });

    registrar.register('ui.navigate', (args) async {
      requireMode();
      final op = args['op'] as String? ?? 'push';
      await navigate(op, args['location'] as String?, (args['arguments'] as Map<String, dynamic>?));
      return <String, dynamic>{'route': currentRoute, 'routeStack': routeStack};
    });

    registrar.register('ui.route', (args) async {
      return <String, dynamic>{'route': currentRoute, 'routeStack': routeStack};
    });

    registrar.register('ui.lifecycle', (args) async {
      return lifecycleInfo();
    });
  }

  // ---------------------------------------------------------------------------
  // Harness-aware interaction (shared by ops and the flow engine)
  // ---------------------------------------------------------------------------

  Future<void> tapTarget(UiTarget target, [ResolvedTarget? resolved]) async {
    if (harness != null) {
      await harness!.tap(target);
      return;
    }
    await tap((resolved ?? await resolveOneAsync(target)).center);
  }

  Future<void> longPressTarget(UiTarget target, ResolvedTarget? resolved, Duration duration) async {
    if (harness != null) {
      await harness!.longPress(target, duration);
      return;
    }
    await longPress((resolved ?? await resolveOneAsync(target)).center, duration);
  }

  Future<void> dragTarget(UiTarget target, ResolvedTarget resolved, Offset delta) async {
    if (harness != null) {
      await harness!.drag(target, delta);
      return;
    }
    await drag(resolved.center, delta);
  }

  Future<void> scrollTarget({UiTarget? target, required Offset delta, UiTarget? untilVisible}) async {
    if (harness != null) {
      await harness!.scroll(target, delta, untilVisible);
      return;
    }
    if (untilVisible != null) {
      await scrollUntilVisible(target, delta, untilVisible);
      return;
    }
    final start = target == null ? screenCenter : (await resolveOneAsync(target)).center;
    await scroll(start, delta);
  }

  Future<void> enterTextTarget({UiTarget? target, required String text, bool submit = false}) async {
    if (harness != null) {
      await harness!.enterText(target, text, submit: submit);
      return;
    }
    await enterText(target: target, text: text, submit: submit);
  }

  Future<void> pressKeyTarget(String key) async {
    if (harness != null) {
      await harness!.pressKey(key);
      return;
    }
    await pressKey(key);
  }
}

class _KeySpec {
  _KeySpec(this.logical, this.physical, [this.character]);
  final LogicalKeyboardKey logical;
  final PhysicalKeyboardKey physical;
  final String? character;
}
