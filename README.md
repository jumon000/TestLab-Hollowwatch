# TestLab-Hollowwatch

Blind test lab for [HollowWatch](https://github.com/jumon000/HollowWatch). A Node/Express service (no browser) that
arms the live product with a sealed bug, dispatches the tester workflow in the HollowWatch repo, freezes the report,
reveals the draw and scores it. Reports are stored on the `lab-reports` branch of the HollowWatch repo.

- Commit-reveal: `commit = sha256(draw:salt)` is shown first; the draw travels to the product only AES-GCM sealed.
- One shared secret `LAB_SECRET` (HKDF-SHA256 -> encryption key and HMAC key), same value on the product and here.
- Env: `LAB_SECRET`, `CONTROL_TOKEN`, `LAB_ACCESS_CODE`, `GH_TOKEN` (fine-grained PAT: Actions + Contents read/write on HollowWatch), `GH_REPO`, `PRODUCT_URL`.
- Run: `npm install && node server.mjs`
