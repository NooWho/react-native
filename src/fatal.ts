type Handler = (error: unknown, fatal?: boolean) => void;

interface ErrorUtils {
  getGlobalHandler(): Handler;
  setGlobalHandler(handler: Handler): void;
}

function category(error: unknown) {
  if (error instanceof TypeError) return "js_fatal_type";
  if (error instanceof RangeError) return "js_fatal_range";
  if (error instanceof ReferenceError) return "js_fatal_reference";
  if (error instanceof SyntaxError) return "js_fatal_syntax";
  return "js_fatal";
}

export function observeFatal(report: (code: string) => void) {
  const { ErrorUtils } = globalThis as typeof globalThis & { ErrorUtils?: ErrorUtils };
  if (!ErrorUtils?.getGlobalHandler || !ErrorUtils.setGlobalHandler) return () => {};
  const previous = ErrorUtils.getGlobalHandler();
  if (typeof previous !== "function") return () => {};
  let listener: typeof report | undefined = report;
  const handler: Handler = (error, fatal) => {
    try {
      if (fatal) listener?.(category(error));
    } finally {
      previous(error, fatal);
    }
  };
  ErrorUtils.setGlobalHandler(handler);
  return () => {
    listener = undefined;
    if (ErrorUtils.getGlobalHandler() === handler) ErrorUtils.setGlobalHandler(previous);
  };
}
