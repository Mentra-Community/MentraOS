/**
 * @mentra/miniapp — SDK for building MentraOS local miniapps.
 *
 * Public entry point. Consumers do:
 *
 *   import {MiniappSession} from "@mentra/miniapp"            // background JSContext
 *   import {useColorScheme} from "@mentra/miniapp/react"      // UI WebView hooks
 *   import {MiniappRequestType} from "@mentra/miniapp/protocol"
 */

export {MiniappSession, NotConnectedError} from "./session"
export {NeedsNewerMentraAppError} from "./needsNewerApp"
export type {
  AuthUpdatePayload,
  ConnectAckPayload,
  DisplayCapabilities,
  GlassesCapabilities,
  HostFeatures,
  MiniappAuthState,
  MiniappRequestError,
  MiniappSessionOptions,
  MiniappVisibility,
} from "./session"
export type {AuthFetchOptions, AuthModule} from "./modules/auth"
export {MiniappConfigurationError} from "./modules/configuration"
export type {
  ConfigurationFile,
  ConfigurationModule,
  ConfigurationIcon,
  FormField,
  FormFieldType,
  FormTable,
  FormTemplate,
  FormCondition,
  FormVariant,
} from "./modules/configuration"
export {
  CONFIGURATION_ICONS,
  CONTROLLER_TYPES,
  controllersOf,
  fieldAsItStands,
  freshFormId,
  matchKey,
  parsePlace,
} from "./modules/configuration"

export {makeRequestId, parseEnvelope, serializeEnvelope} from "./envelope"
export type {MiniappEnvelope} from "./envelope"

export {
  getMentraOSGlobals,
  MENTRAOS_KEYBOARD_CAPABILITY,
  MENTRAOS_KEYBOARD_EVENT,
  MENTRAOS_LAYOUT_EVENT,
} from "./globals"
export type {
  MentraOSGlobals,
  MiniappCapsuleMenuRect,
  MiniappColorScheme,
  MiniappKeyboard,
  MiniappSafeAreaInsets,
} from "./globals"

export {MiniappErrorCode, MiniappRequestType, MiniappResponseType, MiniappStreamType} from "./protocol"
export {CLOUD_STATUS_STREAM} from "./modules/cloud"

// Language registry (issue 021): canonical language types + the validation
// error the typed transcription/translation surfaces throw.
export {
  MiniappValidationError,
  SUPPORTED_LANGUAGE_HINTS,
  SUPPORTED_TRANSCRIPTION_LANGUAGES,
  inLanguage,
  languageNames,
  isTranscriptionLanguage,
} from "./modules/languages"
export type {LanguageHint, TranscriptionLanguage} from "./modules/languages"
export type {CloudClientAudioTransport, CloudClientConnectionStatus, CloudClientStatus} from "./modules/cloud"

// Canonical miniapp manifest hardware contract.
export {HardwareType, HardwareRequirementLevel} from "./hardware"
export type {CameraCapabilities, CameraVideoMode, HardwareRequirement} from "./hardware"

// Transports — exported for advanced uses (forced transport injection, tests)
export {createTransport} from "./transport/auto"
export type {CreateTransportOptions} from "./transport/auto"
export {PostMessageTransport} from "./transport/postmessage"
export {LocalSocketTransport} from "./transport/local-socket"
export type {LocalSocketTransportOptions} from "./transport/local-socket"
export {MockTransport, isMockExplicitlyRequested} from "./transport/mock"
export type {MockTransportOptions} from "./transport/mock"
export type {Transport, TransportDisconnectHandler, TransportMessageHandler} from "./transport/types"

// Module types — useful for typing handlers in consumer code
export type {
  DisplayBreakMode,
  RenderBox,
  RenderElement,
  RenderOptions,
  RenderRectStyle,
  RenderResult,
  RenderTextStyle,
  RenderTextLayout,
  RenderTextLine,
  ViewType,
} from "./modules/display"
export type {
  AccelData,
  AudioChunkData,
  BatteryData,
  ButtonPressData,
  ConnectionData,
  HeadingData,
  HeadPositionData,
  LocationData,
  NotificationDismissedData,
  PhoneNotificationData,
  TouchData,
  TranscriptionData,
  TranslationData,
  UnsubscribeFn,
  VadData,
  WearData,
  WearState,
  WifiData,
} from "./modules/events"
export type {CalendarEvent, CalendarListOptions, CalendarListResult, PhoneWifiEnableResult} from "./modules/phone"
export type {
  PlayAudioOptions,
  SpeakOptions,
  SpeakResult,
  SpeakerState,
  SpeakerStateEvent,
  SpeakerStreamOptions,
  SpeakerStreamSampleRate,
  SpeakerStreamWriteOptions,
  SpeakerStreamWriteResult,
} from "./modules/speaker"
export {SpeakerStreamWriter, SPEAKER_STREAM_MAX_BUFFERED_MS, SPEAKER_WRITE_CHUNK_BYTES} from "./modules/speaker"
export type {SpeechProcessing} from "./modules/speechProcessing"
export type {
  CameraFovPreset,
  CameraFovRequest,
  CameraFovResult,
  CameraRoiPosition,
  CameraSession,
  CameraTransportData,
  CameraWarmUp,
  CameraLightHold,
  CaptureOptions,
  PhotoCapture,
  PhotoCaptureWithPreview,
  PhotoPreview,
  PhotoThumbnail,
  PhotoSize,
  PhotoTaken,
  SessionPhotoOptions,
  SetCameraFovOptions,
  StartVideoRecordingOptions,
  StopVideoRecordingOptions,
  TakePhotoOptions,
  PhotoOptions,
  CameraSource,
  VideoRecordingStarted,
} from "./modules/camera"
export type {DashboardMode} from "./modules/dashboard"
export type {LinkModule, LinkState} from "./modules/link"
export type {CloudModule} from "./modules/cloud"
export type {LedColor, LedControlOptions} from "./modules/led"
export type {
  RestreamDestination,
  StartStreamOptions,
  StreamAudioConfig,
  StreamResolvedConfig,
  StreamResult,
  StreamLiveStats,
  StreamStatus,
  StreamStatusSource,
  StreamVideoConfig,
  StreamPreviewOptions,
  PreviewHandle,
  PreviewHandleState,
  PreviewHandleStatus,
} from "./modules/stream"
export {PreviewError} from "./modules/stream"
export {PREVIEW_ERROR_CODES, PREVIEW_UI_CHANNEL, isPreviewErrorCode} from "./protocol"
export type {PreviewErrorCode, PreviewSource, PreviewStatus} from "./protocol"
export type {
  ShareOptions,
  ShareResult,
  DownloadOptions,
  DownloadResult,
  CodeType,
  ScanCodeOptions,
  ScanCodeResult,
} from "./modules/system"
export {CODE_TYPES} from "./modules/system"
export type {
  MiniappInfo,
  MiniappActionInfo,
  MiniappCompatibility,
  ListMiniappsOptions,
  InstallMiniappCompatibility,
  InstallMiniappCompatibilityRequest,
  InstallMiniappRequest,
  InstallMiniappResult,
  InstallMiniappFailureReason,
  MiniappHardwareRequirement,
  HostScreen,
} from "./modules/miniapps"
export type {ActionContext, ActionHandler, InvokeOptions} from "./modules/actions"

// Domain module types — exported so consumers can type module references
// (rare; most authors interact via session.<module>.<method> directly).
export type {DisplayManager} from "./modules/display"
export type {MiniappsModule} from "./modules/miniapps"
export type {ActionsModule} from "./modules/actions"
export type {TelemetryModule, TelemetryProperties, TelemetryValue} from "./modules/telemetry"
export type {GlassesModule} from "./modules/glasses"
export type {HeadingModule} from "./modules/heading"
export type {ImuModule} from "./modules/imu"
export type {InputModule} from "./modules/input"
export type {LocationModule} from "./modules/location"
export type {MicModule} from "./modules/mic"
export type {
  ComputedRoute,
  ComputedRouteStep,
  ComputeRouteOptions,
  ComputeRouteResult,
  LatLng,
  NavArrived,
  NavError,
  NavigationModule,
  NavManeuver,
  NavOffRoute,
  NavPermissionResult,
  NavPlaceDetails,
  NavPlaceSuggestion,
  NavRerouting,
  NavRoute,
  NavState,
  NavStep,
  NavUpdate,
  Pivot,
  PivotEvent,
  PivotOptions,
  RouteAvoidances,
  StartNavigationOptions,
  TravelMode,
} from "./modules/navigation"
export type {PermissionsModule, PermissionErrorEvent} from "./modules/permissions"
export type {PhoneModule, PhoneNotificationsModule, PhoneCalendarModule} from "./modules/phone"
export type {
  Contact,
  ContactKind,
  ContactPresence,
  ContactSource,
  ContactsListResult,
  ContactsModule,
  ContactsPresenceResult,
  ContactsSearchResult,
  ContactsSourcesResult,
  ContactsUnavailableError,
  ContactsUnavailableReason,
} from "./modules/contacts"
export {MAX_PRESENCE_IDS} from "./modules/contacts"
export type {MiniappProfile, ProfileModule} from "./modules/profile"
export type {
  TranscriptionModule,
  TranscriptionConfig,
  IntentOptions,
  IntentMatch,
  TranscriptionModelStatus,
  TranscriptionOptions,
} from "./modules/transcription"
export type {TranslationModule} from "./modules/translation"
export type {SpeakerModule} from "./modules/speaker"
export type {
  MeetingModule,
  MeetingJoinOptions,
  MeetingSignInOptions,
  MeetingCreateOptions,
  CreatedMeeting,
  MeetingConfiguration,
  MeetingIdentity,
  MeetingIdentityMode,
  MeetingGuestReason,
  MeetingState,
  MeetingEndReason,
  MeetingPhase,
  MeetingProvider,
  MeetingVideoSource,
  MeetingWhepVideoSource,
  MeetingSoftApVideoSource,
  MeetingParticipant,
  MeetingParticipantState,
  MeetingMediaSource,
  MeetingCapability,
  MeetingCapabilities,
  MeetingSoftApProgress,
  MeetingSoftApRecovery,
  MeetingSoftApStep,
  MeetingSoftApStepState,
  MeetingSoftApStepStatus,
  MeetingStillError,
  MeetingStillFailure,
  MeetingStillPhase,
  MeetingStillResult,
  MeetingCallOptions,
  MeetingCallRefusal,
  MeetingCallRefusedError,
  MeetingUnansweredReason,
  MeetingAddContactResult,
} from "./modules/meeting"
export {
  MEETING_HOST_UPDATE_MESSAGE,
  parseMeetingUnansweredReason,
  parseMeetingCapabilities,
  parseMeetingEndReason,
  parseMeetingMediaSource,
  parseMeetingParticipants,
  parseMeetingRecovery,
  parseMeetingSoftApProgress,
  validateMeetingVideoSource,
} from "./modules/meeting"

// Permission types
export type {PermissionType, PermissionRecord} from "./session"

export type {WakeWordEvent, WakeWordOverrides, WakeWordSensitivity} from "./modules/mic"
