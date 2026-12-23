# Noowho Analytics for React Native

Measure screen views, configured events, revenue and error codes in one iOS and Android project. The SDK works with React Native 0.88+ and React 19.3+. It includes TypeScript declarations and has no runtime dependencies beyond React and React Native.

## Connect an Expo app

1. In [Noowho](https://noowho.co), add a mobile app. Register the Android package name, the iOS bundle identifier or both. Copy the public app key from the installation screen.
2. Install the SDK and the Expo modules used in this example. Rebuild the app if you added a native module. Use a development build with the registered identifiers.

```sh
npx expo install @noowho/react-native expo-crypto expo-application @react-native-async-storage/async-storage
```

3. Create one client outside your components in `analytics.ts`. Replace `YOUR_APP_KEY` with the public key. Keep private API tokens out of your app.

```ts
import { createAnalytics } from "@noowho/react-native";
import { applicationId, nativeApplicationVersion } from "expo-application";
import { randomUUID } from "expo-crypto";
import AsyncStorage from "@react-native-async-storage/async-storage";

export const analytics = createAnalytics({
  appId: "YOUR_APP_KEY",
  bundleId: applicationId!,
  version: nativeApplicationVersion!,
  randomUUID,
  storage: AsyncStorage,
  enabled: false,
});
```

4. Connect your privacy preference and your router. This example starts with measurement off. It restores an explicit choice on subsequent launches. Add this to your root layout, preserving your existing providers and navigation.

```tsx
import { Stack, useSegments } from "expo-router";
import { useScreen } from "@noowho/react-native";
import { analytics } from "../analytics";

export default function RootLayout() {
  const route = useSegments().join("/") || "Home";
  useScreen(analytics, route);
  return <Stack />;
}
```

Use the same client in your privacy settings. The switch stays disabled while the preference loads. The screen hook starts measuring the visible screen when the user opts in.

```tsx
import { Switch } from "react-native";
import { useAnalyticsEnabled } from "@noowho/react-native";
import { analytics } from "../analytics";

export function MeasurementSwitch() {
  const enabled = useAnalyticsEnabled(analytics);
  return (
    <Switch
      accessibilityLabel="Share app usage statistics"
      disabled={enabled === undefined}
      value={enabled ?? false}
      onValueChange={(value) => { void analytics.setEnabled(value); }}
    />
  );
}
```

5. Enable measurement in your test build, visit a screen and call `await analytics.flush()` if you want to send immediately. Check the last received signal in Noowho.

## Choose a measurement mode

The default `"standard"` mode supports screens, events, revenue and error codes. For screen views alone, use `"audience"` when creating the client. The following example starts enabled unless the user previously turned measurement off. Set `enabled: false` to wait for an explicit choice.

```ts
export const analytics = createAnalytics({
  appId: "YOUR_APP_KEY",
  bundleId: applicationId!,
  version: nativeApplicationVersion!,
  mode: "audience",
  randomUUID,
  storage: AsyncStorage,
});
```

In audience mode the client sends the app key, mode, platform, bundle identifier, app version and a temporary random visitor value. Each view contains a screen path and a timestamped event ID. Use fixed screen names or route templates without personal data.

- The SDK skips screen dimensions, OS version, acquisition source and first-use date. It ignores `event()`, `error()` and `captureFatalErrors`.
- The visitor value and pending views stay in memory. Restarting the app discards unsent views and generates a new visitor value on the next view. The value also changes at UTC midnight. A person who restarts the app may count more than once per day. Return-day statistics are unavailable.
- With a storage adapter the client reads the saved preference at startup. On a fresh install it writes nothing until `setEnabled()` records a choice. A failed preference read keeps measurement off.
- To change modes, dispose the existing client first. Keep the same app key, bundle identifier, endpoint and storage adapter to preserve an opt-out. Switching to audience mode discards any saved standard queue and metadata, retaining only an explicit preference. A saved audience opt-in cannot enable a standard client configured with `enabled: false`.

## Screens and events

Expo Router route templates keep dynamic values out of screen names. For example, `(tabs)/products/[id]` becomes `/products/:id`. Use `useSegments()` or explicit screen labels. Resolved URLs and route parameters can contain private data. Pass `null` as the screen name to clear the current screen.

For other routers, call `screen` when the active route changes. Repeated reports of the same visible screen count once. Returning after at least 30 minutes in the background starts another view.

```ts
analytics.screen("Checkout");
analytics.event("checkout_started");
analytics.event("purchase", { revenueMinor: 2499, currency: "EUR" });
analytics.error("payment_unavailable");
```

- Define named events in Noowho first. Enable revenue on the matching event goal for purchase amounts.
- Use stable event and error codes of up to 64 characters. Start with a letter and use ASCII letters, digits, dots, underscores or hyphens.
- Revenue is a signed integer in minor units, up to 100,000,000 in absolute value. Supply a three-letter uppercase currency code.
- Screen paths accept up to 128 characters including the leading slash. Use letters, digits, dots, underscores, hyphens and named route parameters. The SDK rejects query strings, fragments, email addresses, numeric segments and UUID segments.
- Choose labels without user IDs, addresses, message text, order references or other personal data. Events without an active screen use `/`.

## React Native without Expo

Install `npm install @noowho/react-native`. Pass the current app identifier and release version from your build configuration. The client reads the platform from React Native. Standard mode also reads the OS release and screen dimensions. The client stays inactive on web.

Supply a secure UUID v4 generator through `randomUUID` if your runtime lacks `globalThis.crypto.randomUUID()`. You can use any storage adapter with asynchronous `getItem(key)` and `setItem(key, value)` methods, such as a named Async Storage v3 instance. The optional `removeItem(key)` method helps clear a saved choice if an opt-out write fails.

## Client options

| Option | Behavior |
| --- | --- |
| `appId` | Required public key for the Noowho app |
| `bundleId` | Required Android package name or iOS bundle identifier |
| `version` | Required release version, for example `1.4.0` |
| `mode` | Defaults to `"standard"`. Use `"audience"` for screen views only. |
| `enabled` | Defaults to `true`. Pass `false` to wait for explicit opt-in. A saved opt-out always takes precedence at startup. |
| `storage` | Persists the local preference. Standard mode also saves the first measured UTC day, daily visitor and offline queue. |
| `randomUUID` | Synchronous function that returns a new secure UUID v4 on each call |
| `source` | Optional acquisition label such as `newsletter` in standard mode. With storage, the first measured source is retained. |
| `captureFatalErrors` | Defaults to `false`. In standard mode, reports a fixed category when React Native passes a fatal JS exception to its global handler. |
| `endpoint` | Full collector URL. Defaults to `https://collect.noowho.co/collect/app`. Use HTTPS, except for local development. |
| `onIssue` | Optional diagnostic callback receiving an issue code and, for delivery failures, HTTP status or zero for a transport failure |

The optional fatal handler immediately delegates to the existing React Native error handler. It sends a fixed code such as `js_fatal_type`, excluding exception names, messages and stacks. Delivery depends on whether the runtime can complete the request or save the queue before termination. Native crashes and exceptions handled by a React error boundary require separate reporting.

## Delivery and privacy

- The client sends up to 20 measurements per request after a two-second delay, when the batch fills or when the app moves to the background. Temporary failures use increasing delays and honor the collector's retry interval.
- The queue holds up to 200 measurements. Additional measurements are dropped until space is available. The client discards entries older than 48 hours when loading or processing the queue. In standard mode with storage, pending batches can survive a restart and keep their original timestamps, release version and event IDs.
- The visitor value changes at UTC midnight on the next measurement. A first measured day supports aggregate return statistics. The SDK reads no account, hardware or advertising identifier. Without storage the queue, preference and daily visitor live in memory only, and the first measured day is omitted.
- `await analytics.setEnabled(false)` cancels requests where possible, discards pending data, removes listeners and replaces saved state with the disabled preference. Previously delivered data remains in Noowho. Call `await analytics.setEnabled(true)` to resume.
- `await analytics.flush()` waits for the current delivery attempt and pending storage writes. It respects retry delays. Use `await analytics.dispose()` to stop the client and remove listeners before replacing it. Flush first when you need to send outstanding events.

If verification stays empty, check the installed package name, public app key, consent preference and app version. Use `onIssue` in a development build to check validation errors or delivery status. A 403 can indicate that the app identifier and platform do not match the registration.

## Development

Use Node.js 26 and npm. Run `npm ci`, `npm run lint`, `npm test` and `npm pack --dry-run` to inspect the distributable package.

[MIT license](LICENSE)
