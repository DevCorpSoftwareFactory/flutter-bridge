import 'package:flutter/material.dart';

/// Records route pushes/pops so the bridge can report the route stack.
///
/// Add it to `MaterialApp(navigatorObservers: [bridge.navigatorObserver])`
/// (or to a go_router `observers:` list).
class FlutterBridgeNavigatorObserver extends NavigatorObserver {
  final List<String> _stack = <String>[];

  List<String> get stack => List.unmodifiable(_stack);
  String? get currentRoute => _stack.isEmpty ? null : _stack.last;

  String _name(Route<dynamic>? route) {
    if (route == null) return '<unknown>';
    return route.settings.name ?? route.runtimeType.toString();
  }

  @override
  void didPush(Route<dynamic> route, Route<dynamic>? previousRoute) {
    _stack.add(_name(route));
  }

  @override
  void didPop(Route<dynamic> route, Route<dynamic>? previousRoute) {
    if (_stack.isNotEmpty) _stack.removeLast();
  }

  @override
  void didRemove(Route<dynamic> route, Route<dynamic>? previousRoute) {
    final name = _name(route);
    final index = _stack.lastIndexOf(name);
    if (index >= 0) _stack.removeAt(index);
  }

  @override
  void didReplace({Route<dynamic>? newRoute, Route<dynamic>? oldRoute}) {
    if (_stack.isNotEmpty) {
      _stack.removeLast();
      _stack.add(_name(newRoute));
    }
  }
}
