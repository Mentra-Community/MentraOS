# Wake-word model licences

Decided 2026-12-14. The same note is in `HeyMentraModel.kt` and `HeyMentraModel.swift`; Android ships the same files in `android/src/main/assets/wakeword/`.

- openWakeWord's code is Apache-2.0 (https://github.com/dscripka/openWakeWord).
- `embedding_model.onnx` is derived from Google's speech_embedding model, released under Apache-2.0
  (https://tfhub.dev/google/speech_embedding/1).
- `melspectrogram.onnx` is a parameter-free export of Torch's melspectrogram from the openWakeWord code
  (Apache-2.0).
- `hey_mentra.onnx` was trained by Mentra on CC BY 4.0 TTS voices.
- None of openWakeWord's pre-trained wake-word models (CC BY-NC-SA 4.0,
  https://huggingface.co/davidscripka/openwakeword) are included.
