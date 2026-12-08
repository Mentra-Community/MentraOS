// A sentence-embedding model (multilingual-e5-small) on ONNX Runtime's C API, for TextEmbedder.swift.
#ifndef MENTRA_TEXT_EMBEDDER_C_H
#define MENTRA_TEXT_EMBEDDER_C_H

#include <stddef.h>
#include <stdint.h>

/// Loads the model at `path`; NULL with `error` filled when it can't.
void *mentra_text_embedder_load(const char *path, char *error, size_t error_size);

/// The model's last hidden state for one sentence of `count` token ids: `count * width` floats into `out`
/// (room for `capacity`), its width into `width`. 0 on success; otherwise `error` is filled.
int mentra_text_embedder_run(void *embedder, const int64_t *ids, size_t count, float *out, size_t capacity,
                             size_t *width, char *error, size_t error_size);

void mentra_text_embedder_free(void *embedder);

#endif
