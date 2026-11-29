# Pinned Emscripten toolchain

Builds use the content-addressed OCI image recorded in `../toolchain.lock`,
not the mutable `6.0.9` tag.

- `emsdk.Dockerfile`, `emsdk-entrypoint.sh`, `emsdk-LICENSE`, and
  `emscripten-releases-tags.json` are byte-for-byte files from emsdk commit
  `5eb0bde7585670252e8ba05e9d361627bffd08b5` (the 6.0.9 release commit).
- That release map binds Emscripten 6.0.9 to the emscripten-releases revision
  `f04ea239d533260dd1db760dd2d668d5f9a88d6b`.
- `dockerhub-tag-6.0.9.json` is the Docker Hub API response that binds the
  multi-platform digest and its amd64/arm64 images.
- `toolchain.sbom.cdx.json` inventories those identities.
