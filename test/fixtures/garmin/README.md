# Garmin fixtures

- `*__test_*.json`: real Garmin Connect responses recorded by [garth](https://github.com/matin/garth)'s test
  suite (MIT, see `LICENSE.garth`), from the same backend services the Personal API serves (HRV ranges,
  weigh-in ranges, the activity list, daily sleep, daily summaries). Already anonymised upstream.
- `openapi-synthetic.json`: one record per endpoint with every property in Garmin's Personal API OpenAPI
  document, using Garmin's own example values where the document gives one.

`scripts/garmin-coverage.mjs` runs each record through the cache trim and the mapping and fails if any
field is lost or stored without being exposed. `test/garmin-sim.mjs` generates a full synthetic year.
