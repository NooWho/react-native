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

Install `npm install @noowho/react-native`. Pass the current app identifier and release version from your build configuration. The client reads the platform, OS release and screen dimensions from React Native. It stays inactive on web.

Supply a secure UUID v4 generator through `randomUUID` if your runtime lacks `globalThis.crypto.randomUUID()`. You can use any storage adapter with asynchronous `getItem(key)` and `setItem(key, value)` methods, such as a named Async Storage v3 instance. The optional `removeItem(key)` method helps clear a saved choice if an opt-out write fails.

## Client options

| Option | Behavior |
| --- | --- |
| `appId` | Required public key for the Noowho app |
| `bundleId` | Required Android package name or iOS bundle identifier |
| `version` | Required release version, for example `1.4.0` |
| `enabled` | Defaults to `true`. Pass `false` to wait for explicit opt-in. A saved opt-out always takes precedence at startup. |
| `storage` | Persists the local preference, first measured UTC day, daily visitor and offline queue |
| `randomUUID` | Synchronous function that returns a new secure UUID v4 on each call |
| `source` | Optional acquisition label such as `newsletter`. With storage, the first measured source is retained. |
| `captureFatalErrors` | Defaults to `false`. Reports a fixed error category when the React Native runtime passes a fatal JS exception to its global handler. |
| `endpoint` | Full collector URL. Defaults to `https://collect.noowho.co/collect/app`. Use HTTPS, except for local development. |
| `onIssue` | Optional diagnostic callback receiving an issue code and, for delivery failures, HTTP status or zero for a transport failure |

The optional fatal handler immediately delegates to the existing React Native error handler. It sends a fixed code such as `js_fatal_type`, excluding exception names, messages and stacks. Delivery depends on whether the runtime can complete the request or save the queue before termination. Native crashes and exceptions handled by a React error boundary require separate reporting.

## Delivery and privacy

- The client sends up to 20 measurements per request after a two-second delay, when the batch fills or when the app moves to the background. Temporary failures use increasing delays and honor the collector's retry interval.
- The queue holds up to 200 measurements. Additional measurements are dropped until space is available. The client discards entries older than 48 hours when loading or processing the queue. With storage, pending batches can survive a restart and keep their original timestamps, release version and event IDs.
- The visitor value changes at UTC midnight on the next measurement. A first measured day supports aggregate return statistics. The SDK reads no account, hardware or advertising identifier. Without storage the queue, preference and daily visitor live in memory only, and the first measured day is omitted.
- `await analytics.setEnabled(false)` cancels requests where possible, discards pending data, removes listeners and replaces saved state with the disabled preference. Previously delivered data remains in Noowho. Call `await analytics.setEnabled(true)` to resume.
- `await analytics.flush()` waits for the current delivery attempt and pending storage writes. It respects retry delays. Use `await analytics.dispose()` to stop the client and remove listeners before replacing it. Flush first when you need to send outstanding events.

If verification stays empty, check the installed package name, public app key, consent preference and app version. Use `onIssue` in a development build to check validation errors or delivery status. A 403 can indicate that the app identifier and platform do not match the registration.

## Development

Use Node.js 26 and npm. Run `npm ci`, `npm run lint`, `npm test` and `npm pack --dry-run` to inspect the distributable package.

[MIT license](LICENSE)
