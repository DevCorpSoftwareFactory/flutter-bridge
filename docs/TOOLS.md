# flutter-bridge — MCP tool reference

Generated from the running server (`npm run docs:tools`); do not edit by hand.

**113 tools** across 18 families.

Tools that operate on a session accept an optional `sessionId` argument that targets a
specific session (defaults to the most recently active one), so it is omitted from
each table below.

The 6 global tools do not accept `sessionId`: `payload_drop`, `payload_page`, `session_attach`, `session_devices`, `session_launch`, `session_list`.

## Actions (bridge)

### `action_list`

Lists the business actions the app registered with the bridge.

_No parameters._

### `action_run`

Runs a registered app action (e.g. login, checkout) with JSON args and returns its result. Debug-only.

| Parameter | Type | Description |
|---|---|---|
| `name` | string |  |
| `args` | object |  |

## Bridge, UI, state, actions, flows and screens

### `bridge_app_info`

Returns app name, package, version, build mode, platform, device, locale, theme and the current route stack.

_No parameters._

### `bridge_events`

Returns push events received from the app (type, seq, ts, payload): logs, state changes, janky frames, network traffic and flow steps. Use sinceSeq/nextSeq to page; flow events are always delivered.

| Parameter | Type | Description |
|---|---|---|
| `sinceSeq` | integer | Only events with seq greater than this (from a previous nextSeq) |
| `types` | array<string> | Only these event types (log, state, action, flow, frame, net) |
| `limit` | integer | Max events (default 200, newest kept) |

### `bridge_screen_capture`

Captures the current screen, a widget by inspector id, or a rectangular region as a PNG. Unlike the inspector screenshot, this works for the whole viewport.

| Parameter | Type | Description |
|---|---|---|
| `target` | string | Inspector id of a widget, or omit for the whole screen |
| `rect` | { left: number, top: number, width: number, height: number } | Logical-pixel region to capture; mutually exclusive with target |
| `margin` | integer |  |
| `maxPixelRatio` | number |  |

### `bridge_set_config`

Updates the in-app bridge config (redaction patterns, log buffer size, screenshot pixel budget). The new redaction patterns also apply to the server's own log and event buffers.

| Parameter | Type | Description |
|---|---|---|
| `redact` | array<string> | Additional redaction regexes (applied on top of the built-ins) |
| `logBuffer` | integer | App log ring buffer capacity |
| `maxScreenshotPixels` | integer | Pixel budget for screen captures |

### `bridge_status`

Reports whether the app includes flutter_dev_bridge (and which capabilities it enables). Call this before bridge-dependent tools.

_No parameters._

## Debugger and evaluation

### `debug_add_breakpoint`

Adds a breakpoint by script URI and line, or at the entry of a function. Returns the breakpoint id.

| Parameter | Type | Description |
|---|---|---|
| `scriptUri` | string | Script URI like package:my_app/main.dart |
| `line` | integer | Line number (1-based) |
| `functionId` | string | Function id to break at entry instead of script/line |

### `debug_eval`

Evaluates a Dart expression in the currently paused frame (or at top level when running). Disabled unless BRIDGE_ALLOW_EVAL=true. Use it to read variables or call getters.

| Parameter | Type | Description |
|---|---|---|
| `expression` | string |  |
| `frameIndex` | integer | Frame to evaluate in (requires a paused stack) |

### `debug_instances`

Lists live instances of a class (getInstances). Find classes by name with `className: 'CartModel'` after listing classes via the library id, or pass classId directly.

| Parameter | Type | Description |
|---|---|---|
| `classId` | string | Class id (from a library or getObject) |
| `className` | string | Class name to resolve from the isolate's root library |
| `limit` | integer |  |
| `includeSubclasses` | boolean |  |

### `debug_invoke`

Invokes a regular method (not a getter, setter or constructor) on an object, class or library by selector, with optional argument object ids (invoke). Does not evaluate source code and is not gated by BRIDGE_ALLOW_EVAL.

| Parameter | Type | Description |
|---|---|---|
| `targetId` | string | Receiver object id, class id or library id |
| `selector` | string | Method name, e.g. toString or add |
| `argumentIds` | array<string> | Object ids of the positional arguments |

### `debug_kill_isolate`

Kills an isolate as Isolate.kill(IMMEDIATE) would (kill). Defaults to the main isolate; killing it terminates the running app.

| Parameter | Type | Description |
|---|---|---|
| `isolateId` | string | Isolate id (from vm_isolates). Defaults to the main isolate |

### `debug_list_breakpoints`

Lists the breakpoints currently set in the isolate (the breakpoints field of getIsolate).

_No parameters._

### `debug_object`

Returns a VM object by id: instances show their fields, lists/maps/strings can be paginated with offset and count (getObject).

| Parameter | Type | Description |
|---|---|---|
| `objectId` | string | Object id (from debug_instances, debug_eval, debug_object fields, …) |
| `offset` | integer | Start index for indexable objects |
| `count` | integer | Maximum number of elements to return |

### `debug_pause`

Pauses the main isolate (the VM stops executing Dart).

_No parameters._

### `debug_pause_event`

Returns the event that describes why the isolate is paused (breakpoint, exception, interrupt, exit, …) via getIsolatePauseEvent.

_No parameters._

### `debug_remove_breakpoint`

Removes a breakpoint by its id.

| Parameter | Type | Description |
|---|---|---|
| `breakpointId` | string |  |

### `debug_resume`

Resumes the main isolate after a pause or breakpoint.

_No parameters._

### `debug_scripts`

Lists the scripts of the app (URIs and ids) so breakpoints and evaluation can target them.

_No parameters._

### `debug_set_exception_mode`

Sets when the VM pauses on thrown exceptions: none, unhandled or all (setExceptionPauseMode). Kept separate from debug_set_pause_mode because it targets the deprecated, exception-specific RPC.

| Parameter | Type | Description |
|---|---|---|
| `mode` | `none` | `unhandled` | `all` |  |

### `debug_set_library_debuggable`

Enables or disables breakpoints and stepping for one library (setLibraryDebuggable). Useful to mute framework or dependency code while debugging.

| Parameter | Type | Description |
|---|---|---|
| `libraryId` | string | Library id (from getIsolate libraries or debug_scripts) |
| `debuggable` | boolean | true to allow breakpoints/stepping in the library, false to disable them |

### `debug_set_pause_mode`

Sets when the isolate pauses on exceptions: none, unhandled or all (setIsolatePauseMode).

| Parameter | Type | Description |
|---|---|---|
| `mode` | `none` | `unhandled` | `all` |  |

### `debug_source_report`

Returns a source report for the isolate: coverage (hit/missed lines per script), possible breakpoints or branch coverage.

| Parameter | Type | Description |
|---|---|---|
| `kind` | `coverage` | `possibleBreakpoints` | `branchCoverage` |  |
| `scriptId` | string | Restrict to one script id (from debug_scripts) |

### `debug_stack`

Returns the current stack of the paused isolate, with frames, functions, scripts and line numbers.

| Parameter | Type | Description |
|---|---|---|
| `limit` | integer |  |

## Flows (bridge)

### `flow_cancel`

Cancels a running flow by run id.

| Parameter | Type | Description |
|---|---|---|
| `runId` | string |  |

### `flow_list`

Lists the flows defined in the app (YAML assets or Dart registrations).

_No parameters._

### `flow_result`

Returns a flow run's result: per-step status, errors, log sequence ids and the label of each step's screenshot. Screenshots are object refs and only included when includeScreenshots is true.

| Parameter | Type | Description |
|---|---|---|
| `runId` | string |  |
| `includeScreenshots` | boolean | Include screenshot object refs in the result (default false) |

### `flow_run`

Runs a named flow inside the app. By default it waits and returns the per-step result (asserts, logs and, when requested, screenshot refs); pass wait:false to get {runId, status} back immediately and poll flow_status / flow_result. Steps are tagged in the VM timeline for profiling.

| Parameter | Type | Description |
|---|---|---|
| `name` | string |  |
| `params` | object | Values for {{param}} placeholders in the step args |
| `group` | string | Tag attached to the run, its events, its timeline entries and the result |
| `timeoutMs` | integer |  |
| `wait` | boolean | Wait for the result (default true); false returns the run id immediately |
| `includeScreenshots` | boolean | Include screenshot object refs in the result (default false) |

### `flow_status`

Returns the status of a flow run started with flow_run: running, passed, failed or cancelled, plus step progress.

| Parameter | Type | Description |
|---|---|---|
| `runId` | string |  |

## Frame statistics (bridge)

### `frames_stats`

Returns frame timing statistics collected by the bridge (jank count, worst frame, percentiles).

| Parameter | Type | Description |
|---|---|---|
| `reset` | boolean |  |

### `frames_watch`

Enables or disables push notifications for frame timings (bridge_events of type 'frame').

| Parameter | Type | Description |
|---|---|---|
| `enabled` | boolean |  |

## Flutter inspector

### `inspect_children`

Returns the direct children of one widget node: summary children (user code only, default) or details children. Use inspect_widget_tree to get node ids.

| Parameter | Type | Description |
|---|---|---|
| `id` | string | Widget node id (the valueId field of a node from inspect_widget_tree) |
| `summary` | boolean | Return the summary tree (default) |
| `details` | boolean | Return the details subtree instead of the summary |

### `inspect_creation_tracked`

Reports whether the app was built with widget creation tracking (needed for source-location info in the inspector).

_No parameters._

### `inspect_debug_flags`

Debug-only: reads or toggles framework debug overlays through their service extensions: paint size, paint baselines, repaint rainbow, performance overlay, debug banner and time dilation. Omit `enabled` to read the current value. timeDilation is numeric and can only be read here. These flags affect the running app's rendering and are intended for debug/profile builds.

| Parameter | Type | Description |
|---|---|---|
| `flag` | `paintSize` | `paintBaselines` | `repaintRainbow` | `performanceOverlay` | `debugBanner` | `timeDilation` | Debug flag to read or toggle |
| `enabled` | boolean | New value. Omit to read the current value |

### `inspect_details`

Returns the details subtree of one widget node (id from inspect_widget_tree): properties and children up to subtreeDepth.

| Parameter | Type | Description |
|---|---|---|
| `id` | string | Widget node id (the valueId field of a node from inspect_widget_tree) |
| `subtreeDepth` | integer |  |

### `inspect_dump`

Prints a framework tree through its debug service extension: widget, render, layer, focus or semantics. Useful for layout problems where the widget tree is not enough.

| Parameter | Type | Description |
|---|---|---|
| `tree` | `widget` | `render` | `layer` | `focus` | `semantics` | Which tree to dump |

### `inspect_layout_node`

Returns the Layout Explorer data for a flex node (Row/Column): children, flex factors, fit and sizes, as DevTools shows it.

| Parameter | Type | Description |
|---|---|---|
| `id` | string | Widget node id (valueId from inspect_widget_tree) |
| `subtreeDepth` | integer |  |

### `inspect_parent_chain`

Returns the ancestors of a widget node (from the node up to the root). Each ancestor is returned without its children by default, which is what a chain means; pass includeChildren to get every subtree too (very large).

| Parameter | Type | Description |
|---|---|---|
| `id` | string | Widget node id (the valueId field of a node from inspect_widget_tree) |
| `includeChildren` | boolean | Include each ancestor's full subtree (can be very large) |

### `inspect_properties`

Returns the diagnostic properties of a widget node (color, size, constraints, state, etc.).

| Parameter | Type | Description |
|---|---|---|
| `id` | string | Widget node id (the valueId field of a node from inspect_widget_tree) |

### `inspect_pub_roots`

Returns the project source directories the inspector treats as user code.

_No parameters._

### `inspect_screenshot`

Renders one widget (by inspector node id) to a PNG image and returns it as an image. Optional margin and pixel ratio.

| Parameter | Type | Description |
|---|---|---|
| `id` | string | Widget node id (the valueId field from inspect_widget_tree) |
| `margin` | integer |  |
| `maxPixelRatio` | number |  |

### `inspect_select`

Programmatically selects a widget in the inspector (as if clicked in DevTools) so inspect_selected returns it.

| Parameter | Type | Description |
|---|---|---|
| `id` | string | Widget node id (the valueId field of a node from inspect_widget_tree) |

### `inspect_selected`

Returns the currently selected widget (summary and full variants). The full variant omits children by default; pass includeChildren to include the subtree.

| Parameter | Type | Description |
|---|---|---|
| `includeChildren` | boolean | Include the selected node's full subtree (can be very large) |

### `inspect_set_layout`

Changes flex layout properties of a node at runtime (as the DevTools Layout Explorer does): fit, flex factor, main/cross axis alignment. mainAxisAlignment and crossAxisAlignment must be provided together (one alone is rejected with BAD_REQUEST). Debug-only visual mutation; hot reload/restart restores the code defaults.

| Parameter | Type | Description |
|---|---|---|
| `id` | string | Widget node id (valueId from inspect_widget_tree) |
| `flexFit` | `tight` | `loose` |  |
| `flexFactor` | integer |  |
| `mainAxisAlignment` | `start` | `end` | `center` | `spaceBetween` | `spaceAround` | `spaceEvenly` |  |
| `crossAxisAlignment` | `start` | `end` | `center` | `stretch` | `baseline` |  |

### `inspect_set_pub_roots`

Sets the project source directories used to decide what counts as user code in the widget tree summary.

| Parameter | Type | Description |
|---|---|---|
| `dirs` | array<string> | Absolute directory paths |
| `add` | boolean | Add to the current roots instead of replacing them |

### `inspect_widget_tree`

Returns the Flutter widget tree from the built-in inspector. Modes: summary (user code only), full (every element) or previews (text previews). Optionally filter by type, text or key and limit depth.

| Parameter | Type | Description |
|---|---|---|
| `mode` | `summary` | `full` | `previews` | Tree detail level (default summary) |
| `maxDepth` | integer | Trim the returned tree beyond this depth |
| `type` | string | Keep only nodes whose type contains this string (case-insensitive) |
| `text` | string | Keep only nodes whose description contains this string |
| `key` | string | Keep only nodes whose widget key appears in the diagnostic description (e.g. GlobalKey<FormState>) |

## dart:io extensions

### `io_http_enable`

Turns timeline logging for dart:io HTTP requests on or off.

| Parameter | Type | Description |
|---|---|---|
| `enabled` | boolean |  |

### `io_http_profile`

Returns the HTTP requests made through dart:io HttpClient (method, uri, status, timings) without any bridge package. Call io_http_enable first to record.

| Parameter | Type | Description |
|---|---|---|
| `clear` | boolean | Clear the profile after reading |

### `io_http_request`

Returns the headers and (when available) bodies of one request from the dart:io HTTP profile.

| Parameter | Type | Description |
|---|---|---|
| `id` | string | Request id from io_http_profile |

### `io_open_resources`

Lists files and processes currently open by the app through dart:io (leaks of file handles or child processes show up here).

_No parameters._

### `io_sockets`

Returns the socket profile of the app (open sockets, sent/received bytes) and optionally enables profiling.

| Parameter | Type | Description |
|---|---|---|
| `enable` | boolean | Turn socket profiling on |
| `clear` | boolean | Clear collected statistics |

## Logs

### `logs_clear`

Clears the server-side log buffer for the session and the app's own log buffer (when the bridge is available).

_No parameters._

### `logs_errors`

Returns error/fatal log entries (uncaught exceptions, Flutter framework errors) since a cursor.

| Parameter | Type | Description |
|---|---|---|
| `sinceSeq` | integer |  |

### `logs_tail`

Returns buffered logs from the app (print, debugPrint, developer.log, Flutter errors and structured bridge logs). Filter by level, tag or regex; use sinceSeq/nextSeq to page.

| Parameter | Type | Description |
|---|---|---|
| `sinceSeq` | integer | Only entries with seq greater than this (from a previous nextSeq) |
| `level` | `trace` | `debug` | `info` | `warn` | `error` | `fatal` | Minimum level |
| `tags` | array<string> | Only entries with these tags |
| `regex` | string | Case-insensitive regex over message/error |
| `limit` | integer | Max entries (default 500, newest kept) |

## Memory and leaks

### `mem_allocation_profile`

Returns the allocation profile of the heap per class (live/allocated bytes and instances), optionally forcing a GC first and grouping by class name across isolates.

| Parameter | Type | Description |
|---|---|---|
| `gc` | boolean | Collect garbage before profiling |
| `top` | integer | Return only the N classes with the most live bytes |

### `mem_allocation_traces`

Returns allocation traces (a CpuSamples object) for classes with tracing enabled by mem_trace_class_allocations. Optionally restrict to one class and to a time window [timeOriginMicros, timeOriginMicros + timeExtentMicros].

| Parameter | Type | Description |
|---|---|---|
| `classId` | string | Class id from mem_classes (only traces of this class) |
| `timeOriginMicros` | integer | Window start, microseconds since epoch |
| `timeExtentMicros` | integer | Window duration in microseconds |

### `mem_classes`

Lists the classes of the isolate with instance counts and shallow size (getClassList).

_No parameters._

### `mem_heap_snapshot`

Requests a full heap snapshot and saves it to a resource file (.heapsnapshot, openable in Chrome DevTools Memory / Dart DevTools). The VM streams binary chunks; collection stops after a short idle window.

_No parameters._

### `mem_inbound_refs`

Lists every object that references a given object (who holds it).

| Parameter | Type | Description |
|---|---|---|
| `objectId` | string |  |
| `limit` | integer |  |

### `mem_instances_of`

Lists live instances of a class from mem_classes. With `full: true` it also fetches each instance's full object with getObject, capped at 20 objects per call.

| Parameter | Type | Description |
|---|---|---|
| `classId` | string | Class id from mem_classes |
| `limit` | integer |  |
| `full` | boolean | Fetch the full object of each instance (getObject), capped at 20 instances |

### `mem_retaining_path`

Answers 'what keeps this object alive?': returns the retaining path from an object id (or from an instance found by class) up to a root (GC root, static field,…). This is the leak-hunting tool.

| Parameter | Type | Description |
|---|---|---|
| `objectId` | string | Object id (from mem_instances_of / debug_instances) |
| `classId` | string | Alternatively: find the first instance of this class |
| `limit` | integer |  |

### `mem_trace_class_allocations`

Enables or disables allocation tracing for one class (setTraceClassAllocation). Traces are then read with mem_allocation_traces; tracing costs performance while enabled.

| Parameter | Type | Description |
|---|---|---|
| `classId` | string | Class id from mem_classes |
| `enable` | boolean | true to start tracing allocations, false to stop |

## Network capture (bridge)

### `net_clear`

Clears the network exchanges buffered in the app.

_No parameters._

### `net_request_detail`

Returns headers and (optionally) bodies of one captured request. Bodies are redacted before leaving the app.

| Parameter | Type | Description |
|---|---|---|
| `id` | string |  |
| `includeBody` | boolean |  |

### `net_requests`

Lists HTTP requests captured by the bridge (method, uri, status, duration). For dart:io traffic without the bridge, use vm_info's dart:io HTTP profile through the VM extensions.

| Parameter | Type | Description |
|---|---|---|
| `sinceSeq` | integer |  |
| `limit` | integer |  |

### `net_watch`

Enables or disables push notifications for captured network exchanges (bridge_events of type 'net').

| Parameter | Type | Description |
|---|---|---|
| `enabled` | boolean |  |

## Object ids (bridge)

### `objects_dispose`

Frees `$ref` object ids the app retained for earlier tool results (optionally scoped to one group).

| Parameter | Type | Description |
|---|---|---|
| `ids` | array<string> | Object ids such as 'obj_12' |
| `group` | string | Object group the ids belong to |

## payload

### `payload_drop`

Frees a stored payload once every page has been consumed.

| Parameter | Type | Description |
|---|---|---|
| `payloadId` | string | payloadId returned by a paged result |

### `payload_page`

Returns one page of a result that was too large to inline. Concatenate the chunk fields in page order to rebuild the exact JSON. Pages expire after 10 minutes.

| Parameter | Type | Description |
|---|---|---|
| `payloadId` | string | payloadId returned by a paged result |
| `page` | integer | 1-based page number |

## Performance and timeline

### `perf_capture_timeline`

Captures the VM timeline (optionally since a microsecond timestamp) and saves it as a resource file for Perfetto analysis. Returns the file path and a size summary.

| Parameter | Type | Description |
|---|---|---|
| `sinceMicros` | integer | Only events since this microsecond timestamp (from perf_timeline_now) |
| `perfetto` | boolean | Export in Perfetto format (default true) |

### `perf_cpu_profile`

Collects CPU samples of the isolate over a time window (default: everything since start) and aggregates the hottest functions. Optionally filters samples by a user tag set by the app or by flow steps.

| Parameter | Type | Description |
|---|---|---|
| `userTag` | string | Only samples with this user tag (timeline tags set by the app or flows) |
| `timeOriginMicros` | integer | Window start (default 0) |
| `timeExtentMicros` | integer | Window length (default: up to now) |
| `topFunctions` | integer | Return this many hottest functions (default 20) |

### `perf_timeline_flags`

Reads or sets which timeline streams are recorded (Dart, GC, Compiler, Embedder, API…). Set flags before starting a trace for complete data.

| Parameter | Type | Description |
|---|---|---|
| `set` | array<string> | Streams to enable, e.g. ['Dart','GC','Embedder','Compiler','API'] |
| `clear` | boolean | Clear the recorded timeline first |

### `perf_timeline_now`

Returns the current timeline microsecond timestamp (use it as sinceMicros for the next capture).

_No parameters._

## Session lifecycle

### `session_attach`

Connects to an already running debug/profile session by VM service URI (from `flutter run` output or an IDE). Use when the app was started outside this server.

| Parameter | Type | Description |
|---|---|---|
| `vmServiceUri` | string | VM service URI like http://127.0.0.1:51830/u37pq71Re0k=/ (default: VM_SERVICE_URI) |

### `session_devices`

Lists devices and emulators available to the Flutter tool (flutter devices). Use before session_launch to pick a device id.

_No parameters._

### `session_devtools_uri`

Returns the DevTools URL for the current session (open it in a browser for the human DevTools UI).

_No parameters._

### `session_hot_reload`

Hot reloads the app (keeps state). Uses the flutter tool when launched here, otherwise reloadSources on the VM.

_No parameters._

### `session_hot_restart`

Hot restarts the app (resets state). Requires a session launched by this server.

_No parameters._

### `session_launch`

Starts the app with `flutter run --machine` (device, mode, flavor, dart-defines and entrypoint), discovers the VM service URI and connects. Creates a new session unless one is already running. Profile mode is read-only: UI, actions and state writes are debug-gated.

| Parameter | Type | Description |
|---|---|---|
| `deviceId` | string | Target device id from session_devices |
| `appDir` | string | Override the app directory (default: APP_DIR or cwd) |
| `mode` | `debug` | `profile` | Build mode (default: debug); profile disables mutating bridge ops |
| `flavor` | string | Android/iOS build flavor (`--flavor`) |
| `dartDefines` | array<string> | `--dart-define KEY=VALUE` entries, in order |
| `target` | string | Entrypoint file (`-t`), e.g. lib/main_dev.dart |

### `session_list`

Lists every session managed by this server with its connection state.

_No parameters._

### `session_status`

Reports the active session: connection, VM service URI, isolates, DevTools URI, Flutter process and the installed bridge capabilities.

_No parameters._

### `session_stop`

Stops the flutter process (if any), closes the VM connection and removes the session.

_No parameters._

## State (bridge)

### `state_diff`

Diffs two labeled state snapshots and returns the changed paths.

| Parameter | Type | Description |
|---|---|---|
| `fromLabel` | string |  |
| `toLabel` | string |  |

### `state_get`

Reads one state value by dot path (e.g. 'cart.items' or 'auth.user').

| Parameter | Type | Description |
|---|---|---|
| `path` | string |  |

### `state_list`

Lists the state paths the app exposes to the bridge (readable/writable).

| Parameter | Type | Description |
|---|---|---|
| `prefix` | string |  |

### `state_set`

Writes one state value by dot path. Debug-only and disabled unless BRIDGE_ALLOW_STATE_WRITE=true (both client and app must allow it).

| Parameter | Type | Description |
|---|---|---|
| `path` | string |  |
| `value` | any |  |

### `state_snapshot`

Takes a labeled snapshot of the exposed state (for before/after diffs).

| Parameter | Type | Description |
|---|---|---|
| `label` | string |  |

### `state_unwatch`

Stops change notifications for one state path.

| Parameter | Type | Description |
|---|---|---|
| `path` | string |  |

### `state_watch`

Subscribes to change notifications for one state path; changes arrive as bridge_events of type 'state'.

| Parameter | Type | Description |
|---|---|---|
| `path` | string | Dot path, e.g. 'cart.items' |

## Flutter toolchain

### `toolchain_analyze`

Runs `flutter analyze` and returns the diagnostics.

| Parameter | Type | Description |
|---|---|---|
| `path` | string | Analyze a sub-path instead of the whole project |

### `toolchain_build_size`

Runs `flutter build <target> --analyze-size` (the flag is rejected on debug builds) and saves the raw analyzer output as a text resource. The output is not parsed: read the saved file for per-symbol sizes.

| Parameter | Type | Description |
|---|---|---|
| `target` | `apk` | `appbundle` | `ios` | `macos` | `linux` | `windows` | `web` |  |

### `toolchain_deeplink_validate`

Launches a deep link on a connected Android device with adb (`am start -W -a android.intent.action.VIEW -d <uri>`) and reports the launch status and resolved activity. adb must be on PATH. Returns UNSUPPORTED when no Android device is reachable, when several devices are connected and no deviceId is given, or when the given package is not installed.

| Parameter | Type | Description |
|---|---|---|
| `uri` | string | Deep link URI, e.g. myapp://orders/42 |
| `packageName` | string | Android application id to verify on the device before launching, e.g. com.example.my_app |
| `deviceId` | string | adb device serial; defaults to the session device, then to the only connected Android device |

### `toolchain_doctor`

Runs `flutter doctor -v` in the app directory and returns the report.

_No parameters._

### `toolchain_integration_test`

Runs `flutter test integration_test` (or a given file) on the default device and returns the results.

| Parameter | Type | Description |
|---|---|---|
| `file` | string | Specific test file or directory |

### `toolchain_pub_get`

Runs `flutter pub get` in the app directory.

_No parameters._

## UI interaction (bridge)

### `ui_drag`

Drags from a widget by dx/dy pixels.

| Parameter | Type | Description |
|---|---|---|
| `target` | { by: `key` | `text` | `semantics` | `type` | `inspectorId` | `offset`, value: string, index: integer, exact: boolean } | How to locate the widget to interact with |
| `dx` | number |  |
| `dy` | number |  |
| `durationMs` | integer |  |

### `ui_enter_text`

Enters text into a text field (by target, or the focused field) and optionally submits.

| Parameter | Type | Description |
|---|---|---|
| `target` | { by: `key` | `text` | `semantics` | `type` | `inspectorId` | `offset`, value: string, index: integer, exact: boolean } | How to locate the widget to interact with |
| `text` | string |  |
| `submit` | boolean |  |

### `ui_lifecycle`

Returns the app lifecycle state, locale, theme mode and brightness exactly as the bridge reports them.

_No parameters._

### `ui_long_press`

Long-presses a widget located by the same selectors as ui_tap.

| Parameter | Type | Description |
|---|---|---|
| `target` | { by: `key` | `text` | `semantics` | `type` | `inspectorId` | `offset`, value: string, index: integer, exact: boolean } | How to locate the widget to interact with |
| `durationMs` | integer |  |

### `ui_navigate`

Navigates the app: push/replace/go to a location or pop the current route (works with go_router when integrated).

| Parameter | Type | Description |
|---|---|---|
| `op` | `push` | `pop` | `replace` | `go` |  |
| `location` | string |  |
| `arguments` | object |  |

### `ui_press_key`

Sends a key event (enter, escape, tab, backspace, arrows…).

| Parameter | Type | Description |
|---|---|---|
| `key` | string |  |

### `ui_route`

Returns the current route and the route stack.

_No parameters._

### `ui_scroll`

Scrolls by dx/dy, optionally until a target widget is visible.

| Parameter | Type | Description |
|---|---|---|
| `target` | { by: `key` | `text` | `semantics` | `type` | `inspectorId` | `offset`, value: string, index: integer, exact: boolean } | Scrollable to scroll (defaults to the primary scroll view) |
| `dx` | number |  |
| `dy` | number |  |
| `untilVisible` | { by: `key` | `text` | `semantics` | `type` | `inspectorId` | `offset`, value: string, index: integer, exact: boolean } | How to locate the widget to interact with |

### `ui_tap`

Taps a widget located by key, text, semantics label, type, inspector id or offset.

| Parameter | Type | Description |
|---|---|---|
| `target` | { by: `key` | `text` | `semantics` | `type` | `inspectorId` | `offset`, value: string, index: integer, exact: boolean } | How to locate the widget to interact with |
| `warnIfMissed` | boolean |  |

## VM service

### `vm_eval`

Evaluates a Dart expression in the running app (VM evaluate RPC). Powerful and dangerous: disabled unless BRIDGE_ALLOW_EVAL=true. The expression runs in the library scope you pass.

| Parameter | Type | Description |
|---|---|---|
| `expression` | string | Dart expression, e.g. 'WidgetsBinding.instance.platformDispatcher.textScaleFactor' |
| `libraryId` | string | Library id to evaluate in (from debug_scripts). Defaults to the root library of the main isolate. |

### `vm_flags`

Lists the VM flags of the running app with their values (getFlagList).

_No parameters._

### `vm_info`

Returns VM information: version, pid, all isolates with their runnable state, and the Dart/Flutter versions of the running app.

_No parameters._

### `vm_isolates`

Lists isolates of the running app with their pause state, libraries count and extension RPCs (useful to detect the bridge and inspector extensions).

_No parameters._

### `vm_memory`

Returns heap/process memory usage: whole process and per-isolate group breakdown.

_No parameters._

### `vm_ports`

Lists the isolate's open ports and queued microtasks (a growing microtask queue reveals pending work).

_No parameters._

### `vm_set_flag`

Sets a VM flag at runtime (e.g. verbose_gc). Use vm_flags first to see supported names.

| Parameter | Type | Description |
|---|---|---|
| `name` | string | Flag name |
| `value` | string | Flag value |

### `vm_set_name`

Changes the debugging name shown in DevTools and debug output: setName for the isolate when isolateId is given, or setVMName for the whole VM otherwise.

| Parameter | Type | Description |
|---|---|---|
| `name` | string | New debugging name |
| `isolateId` | string | Isolate id (from vm_isolates). Omit to rename the VM itself |

### `vm_streams`

Subscribes to (listen) or unsubscribes from (cancel) a Dart VM service stream (streamListen/streamCancel). Useful streams: Debug, GC, Profiler, Timeline, Extension, Logging, Isolate. Subscriptions made here are re-established automatically after a reconnect.

| Parameter | Type | Description |
|---|---|---|
| `stream` | string | VM stream id, e.g. Debug, GC, Profiler, Timeline, Extension, Logging or Isolate |
| `action` | `listen` | `cancel` | Subscribe (listen) or unsubscribe (cancel) |
