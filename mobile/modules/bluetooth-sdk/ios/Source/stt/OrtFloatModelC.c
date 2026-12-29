#include "OrtFloatModelC.h"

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
    char *input;
    char *output;
} Model;

static const OrtApi *ort(void) { return OrtGetApiBase()->GetApi(ORT_API_VERSION); }

/// Fills `error` with the status's message and frees it; 1 when there was one.
static int failed(OrtStatus *status, char *error, size_t error_size) {
    if (!status) return 0;
    snprintf(error, error_size, "%s", ort()->GetErrorMessage(status));
    ort()->ReleaseStatus(status);
    return 1;
}

void mentra_ort_float_model_free(void *model) {
    Model *m = model;
    if (!m) return;
    free(m->input);
    free(m->output);
    if (m->memory) ort()->ReleaseMemoryInfo(m->memory);
    if (m->session) ort()->ReleaseSession(m->session);
    if (m->env) ort()->ReleaseEnv(m->env);
    free(m);
}

/// A copy of the session's first input (or output) name, freed with free().
static char *first_name(OrtSession *session, int output, char *error, size_t error_size) {
    OrtAllocator *allocator = NULL;
    char *name = NULL;
    if (failed(ort()->GetAllocatorWithDefaultOptions(&allocator), error, error_size)) return NULL;
    OrtStatus *status = output ? ort()->SessionGetOutputName(session, 0, allocator, &name)
                               : ort()->SessionGetInputName(session, 0, allocator, &name);
    if (failed(status, error, error_size)) return NULL;
    char *copy = strdup(name);
    OrtStatus *freed = ort()->AllocatorFree(allocator, name);
    if (freed) ort()->ReleaseStatus(freed);
    return copy;
}

void *mentra_ort_float_model_load(const char *path, char *error, size_t error_size) {
    Model *m = calloc(1, sizeof(Model));
    OrtSessionOptions *options = NULL;
    if (failed(ort()->CreateEnv(ORT_LOGGING_LEVEL_WARNING, "hey-mentra", &m->env), error, error_size) ||
        failed(ort()->CreateSessionOptions(&options), error, error_size) ||
        failed(ort()->SetIntraOpNumThreads(options, 1), error, error_size) ||
        failed(ort()->SetInterOpNumThreads(options, 1), error, error_size) ||
        failed(ort()->CreateSession(m->env, path, options, &m->session), error, error_size) ||
        failed(ort()->CreateCpuMemoryInfo(OrtArenaAllocator, OrtMemTypeDefault, &m->memory), error, error_size) ||
        !(m->input = first_name(m->session, 0, error, error_size)) ||
        !(m->output = first_name(m->session, 1, error, error_size))) {
        if (options) ort()->ReleaseSessionOptions(options);
        mentra_ort_float_model_free(m);
        return NULL;
    }
    ort()->ReleaseSessionOptions(options);
    return m;
}

int mentra_ort_float_model_run(void *model, const float *data, size_t count, const int64_t *shape, size_t rank,
                               float *out, size_t capacity, size_t *out_count, char *error, size_t error_size) {
    Model *m = model;
    OrtValue *input = NULL;
    OrtValue *output = NULL;
    OrtTensorTypeAndShapeInfo *info = NULL;
    int result = 1;
    const char *input_names[1] = {m->input};
    const char *output_names[1] = {m->output};
    if (failed(ort()->CreateTensorWithDataAsOrtValue(m->memory, (void *)data, count * sizeof(float), shape, rank,
                                                     ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &input),
               error, error_size))
        goto done;
    if (failed(ort()->Run(m->session, NULL, input_names, (const OrtValue *const *)&input, 1, output_names, 1, &output),
               error, error_size))
        goto done;
    size_t elements = 0;
    float *values = NULL;
    if (failed(ort()->GetTensorTypeAndShape(output, &info), error, error_size) ||
        failed(ort()->GetTensorShapeElementCount(info, &elements), error, error_size) ||
        failed(ort()->GetTensorMutableData(output, (void **)&values), error, error_size))
        goto done;
    if (elements > capacity) {
        snprintf(error, error_size, "output of %zu values is larger than %zu", elements, capacity);
        goto done;
    }
    memcpy(out, values, elements * sizeof(float));
    *out_count = elements;
    result = 0;
done:
    if (info) ort()->ReleaseTensorTypeAndShapeInfo(info);
    if (output) ort()->ReleaseValue(output);
    if (input) ort()->ReleaseValue(input);
    return result;
}

#else

void *mentra_ort_float_model_load(const char *path, char *error, size_t error_size) {
    (void)path;
    if (error_size) error[0] = '\0';
    return NULL;
}

int mentra_ort_float_model_run(void *model, const float *data, size_t count, const int64_t *shape, size_t rank,
                               float *out, size_t capacity, size_t *out_count, char *error, size_t error_size) {
    (void)model, (void)data, (void)count, (void)shape, (void)rank, (void)out, (void)capacity, (void)out_count;
    (void)error, (void)error_size;
    return 1;
}

void mentra_ort_float_model_free(void *model) { (void)model; }

#endif
