# Vergefold TypeScript SDK

The TypeScript client for the Vergefold API.

```sh
npm install @vergefold/sdk
```

It needs Node.js 20 or later, and is an ES module: use `import`. It has no
dependencies.

## Use your `vf login` sign-in

Sign in once with the command line (`vf login --workspace <slug>`). A script then
needs no credential of its own:

```ts
import { client } from "@vergefold/sdk/login";

const vergefold = client(); // your default workspace, or client("acme")

const tables = await vergefold.tables.list();
for (const table of tables.data) {
  console.log(table.name);
}
```

The sign-in lasts 24 hours. After that, calls reject with `LoginError` until
you run `vf login` again. A sign-in made with an older `vf` is not read either:
run `vf login` again.

## Use an app's client

For a job that runs without a person, install an app in your workspace and
use its client:

```ts
import { VergefoldClient } from "@vergefold/sdk";

const vergefold = new VergefoldClient({
  baseUrl: "https://<slug>.vergefold.com/api/v1",
  clientId: process.env.VF_CLIENT_ID,
  clientSecret: process.env.VF_CLIENT_SECRET,
});
```

The client fetches an access token with the id and secret and renews it by
itself. With `VF_CLIENT_ID` and `VF_CLIENT_SECRET` set you can leave both
options out.

## Reference

A list answers one page: its rows are in `.data`.

The guide is at [vergefold.com/docs/platform/typescript-sdk](https://vergefold.com/docs/platform/typescript-sdk),
and every operation is in the API reference at [vergefold.com/docs](https://vergefold.com/docs).

This repository is published from Vergefold's own source. Changes made here
are overwritten by the next release.

Licensed under the Apache License, Version 2.0. See `LICENSE`.
