# Injection Plugin <!-- #omit in toc -->

This is used to inject some code to the produced bundle.<br/>
Particularly useful :
- to share some global context.
- to automatically inject some SDK.
- to initialise some global dependencies.
- ...

## Inject content

It gives you access to the `context.inject()` function.

All the injections will be resolved during the `buildStart` hook,<br/>
so you'll have to "submit" your injection(s) prior to that.<br/>
Ideally, you'd submit it during your plugin's initialization.

There are three positions to inject content:

- `InjectPosition.BEFORE`: Added at the very beginning of the bundle, outside any closure.
- `InjectPosition.MIDDLE`: Added at the begining of the entry file, within the context of the bundle.
- `InjectPosition.AFTER`: Added at the very end of the bundle, outside any closure.

In Rollup-family builds, the post `renderChunk` hook places BEFORE ahead of the output
banner and AFTER behind the output footer, outside any format wrapper. Per-chunk callbacks
receive the code produced by earlier transforms as `sourceOrHash`.

Enable Rolldown's `experimental.nativeMagicString` to generate injection source maps in
Rust. Builds without that capability use JavaScript MagicString.

MIDDLE has no chunk to give to a per-chunk callback, so it skips them.

### Vite dev server

`vite serve` renders no chunks, so the static contents are loaded by `<script type="module">`
tags added to the HTML that goes through Vite's `transformIndexHtml`: BEFORE then MIDDLE in
`<head>`, AFTER at the end of `<body>`. Per-chunk callbacks are skipped.

> [!IMPORTANT]
> Static BEFORE and AFTER contents, including those injected by your `customPlugins`, run in the
> browser in development too, on every page. An injection without a `position` is a BEFORE one.
> If a content only makes sense in a build or in Node.js (it calls `require()`, for example),
> only inject it for a build, or check `typeof window` in it.

What differs from a build:

- **Each position is its own ES module.** It runs in strict mode, so assigning an undeclared
  variable throws. An error in one position doesn't stop the others or the app.
- **Vite sets `process.env.NODE_ENV` and `import.meta.env` in the dev server only.** A build
  leaves them as they are in BEFORE and AFTER. Your own `define` values are replaced in neither.
- **AFTER doesn't wait for a top-level `await`** in the page's modules. In a build, it runs once
  the entry has finished.
- **Another plugin's scripts can come first or last** when that plugin is listed after Datadog's
  and has both `enforce: 'post'` and a `transformIndexHtml` hook with `order: 'post'`.
- **A callback is per-chunk only if it declares exactly one parameter, without a default value.**
  `(chunk = {}) => ...` is called once, without a chunk, and its result is served.

There are three types of injection:

## Distant file

You can give it a distant file.<br/>
Be mindful that a 5s timeout is enforced.

```typescript
context.inject({
    type: 'file',
    value: 'https://example.com/my_file.js',
    position: InjectPosition.BEFORE,
});
```

## Local file

You also give it a local file.<br/>
While you can use either a relative or absolute path, it's best to use an absolute one.<br/>
Remember that the plugins are also bundled before distribution.

```typescript
context.inject({
    type: 'file',
    value: path.resolve(__dirname, '../my_file.js'),
    position: InjectPosition.AFTER,
});
```

## Raw code

Or give it any kind of string.<br/>
Be mindful that the code needs to be executable, or the plugins will crash.

```typescript
context.inject({
    type: 'code',
    value: 'console.log("My un-invasive code");',
    position: InjectPosition.MIDDLE,
});
```
