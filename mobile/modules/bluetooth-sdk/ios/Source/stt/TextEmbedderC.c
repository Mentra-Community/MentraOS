#include "TextEmbedderC.h"

#include <TargetConditionals.h>

#if TARGET_OS_IOS
#include <onnxruntime/onnxruntime_c_api.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    OrtEnv *env;
    OrtSession *session;
    OrtMemoryInfo *memory;
} Embedder;

static const OrtApi *ort(void) { return OrtGetApiBase()->GetApi(ORT_API_VERSION); }

/// Fills `error` with the status's message and frees it; 1 when there was one.
static int failed(OrtStatus *status, char *error, size_t error_size) {
    if (!status) return 0;
    snprintf(error, error_size, "%s", ort()->GetErrorMessage(status));
    ort()->ReleaseStatus(status);
    return 1;
}

void mentra_text_embedder_free(void *embedder) {
    Embedder *e = embedder;
    if (!e) return;
    if (e->memory) ort()->ReleaseMemoryInfo(e->memory);
    if (e->session) ort()->ReleaseSession(e->session);
    if (e->env) ort()->ReleaseEnv(e->env);
    free(e);
}

void *mentra_text_embedder_load(const char *path, char *error, size_t error_size) {
    Embedder *e = calloc(1, sizeof(Embedder));
    OrtSessionOptions *options = NULL;
    if (failed(ort()->CreateEnv(ORT_LOGGING_LEVEL_WARNING, "text-embedder", &e->env), error, error_size) ||
        failed(ort()->CreateSessionOptions(&options), error, error_size) ||
        failed(ort()->SetIntraOpNumThreads(options, 2), error, error_size) ||
        failed(ort()->CreateSession(e->env, path, options, &e->session), error, error_size) ||
        failed(ort()->CreateCpuMemoryInfo(OrtArenaAllocator, OrtMemTypeDefault, &e->memory), error, error_size)) {
        if (options) ort()->ReleaseSessionOptions(options);
        mentra_text_embedder_free(e);
        return NULL;
    }
    ort()->ReleaseSessionOptions(options);
    return e;
}

int mentra_text_embedder_run(void *embedder, const int64_t *ids, size_t count, float *out, size_t capacity,
                             size_t *width, char *error, size_t error_size) {
    Embedder *e = embedder;
    int64_t shape[2] = {1, (int64_t)count};
    int64_t *mask = malloc(count * sizeof(int64_t));
    int64_t *types = calloc(count, sizeof(int64_t));
    for (size_t i = 0; i < count; i++) mask[i] = 1;
    const int64_t *data[3] = {ids, mask, types};
    const char *input_names[3] = {"input_ids", "attention_mask", "token_type_ids"};
    const char *output_names[1] = {"last_hidden_state"};
    OrtValue *inputs[3] = {NULL, NULL, NULL};
    OrtValue *output = NULL;
    OrtTensorTypeAndShapeInfo *info = NULL;
    int result = 1;
    for (int i = 0; i < 3; i++) {
        if (failed(ort()->CreateTensorWithDataAsOrtValue(e->memory, (void *)data[i], count * sizeof(int64_t), shape, 2,
                                                         ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64, &inputs[i]),
                   error, error_size))
            goto done;
    }
    if (failed(ort()->Run(e->session, NULL, input_names, (const OrtValue *const *)inputs, 3, output_names, 1, &output),
               error, error_size))
        goto done;
    size_t elements = 0;
    float *hidden = NULL;
    if (failed(ort()->GetTensorTypeAndShape(output, &info), error, error_size) ||
        failed(ort()->GetTensorShapeElementCount(info, &elements), error, error_size) ||
        failed(ort()->GetTensorMutableData(output, (void **)&hidden), error, error_size))
        goto done;
    if (elements > capacity || elements % count != 0) {
        snprintf(error, error_size, "unexpected output size %zu for %zu tokens", elements, count);
        goto done;
    }
    memcpy(out, hidden, elements * sizeof(float));
    *width = elements / count;
    result = 0;
done:
    if (info) ort()->ReleaseTensorTypeAndShapeInfo(info);
    if (output) ort()->ReleaseValue(output);
    for (int i = 0; i < 3; i++)
        if (inputs[i]) ort()->ReleaseValue(inputs[i]);
    free(mask);
    free(types);
    return result;
}

#else

void *mentra_text_embedder_load(const char *path, char *error, size_t error_size) {
    (void)path;
    if (error_size) error[0] = '\0';
    return NULL;
}

int mentra_text_embedder_run(void *embedder, const int64_t *ids, size_t count, float *out, size_t capacity,
                             size_t *width, char *error, size_t error_size) {
    (void)embedder, (void)ids, (void)count, (void)out, (void)capacity, (void)width, (void)error, (void)error_size;
    return 1;
}

void mentra_text_embedder_free(void *embedder) { (void)embedder; }

#endif
