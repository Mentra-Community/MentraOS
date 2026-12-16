// A single-input, single-output float ONNX model on ONNX Runtime's C API, for HeyMentraModel.swift.
#ifndef MENTRA_ORT_FLOAT_MODEL_C_H
#define MENTRA_ORT_FLOAT_MODEL_C_H

#include <stddef.h>
#include <stdint.h>

/// Loads the model at `path` on one thread; NULL with `error` filled when it can't.
void *mentra_ort_float_model_load(const char *path, char *error, size_t error_size);

/// Runs the model on `data` (`count` floats of shape `shape`, `rank` dimensions) into its first input, and copies its
/// first output into `out` (room for `capacity`), its length into `out_count`. 0 on success; otherwise `error` is filled.
int mentra_ort_float_model_run(void *model, const float *data, size_t count, const int64_t *shape, size_t rank,
                               float *out, size_t capacity, size_t *out_count, char *error, size_t error_size);

void mentra_ort_float_model_free(void *model);

#endif
