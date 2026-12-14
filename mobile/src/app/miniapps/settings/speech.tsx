import {useCallback, useEffect, useState} from "react"
import {ActivityIndicator, ScrollView, View} from "react-native"

import {Header, Screen, Text} from "@/components/ignite"
import LanguageSelector, {LanguageRow} from "@/components/settings/LanguageSelector"
import {Group} from "@/components/ui/Group"
import {RouteButton} from "@/components/ui/RouteButton"
import {Spacer} from "@/components/ui/Spacer"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n"
import {useNavigationStore} from "@/stores/navigation"
import showAlert from "@/utils/AlertUtils"
import {languageName} from "@/utils/languageNames"
import {SETTINGS, useSetting} from "@mentra/engine"
import {
  offlineSpeechModelService,
  phoneLanguage,
  registryLanguage,
  sttModelManager as STTModelManager,
  ttsModelManager as TTSModelManager,
  wakeWordModelManager as WakeWordModelManager,
  type OfflineModelDownloadStatus as DownloadStatus,
} from "@mentra/engine-host-internal"

/**
 * The person's language, and the on-device speech models that follow it. The language is the one answer for the
 * Mentra App, its speech and every miniapp; the models are downloaded for it, so there is nothing else to pick.
 */
export default function SpeechSettingsScreen() {
  const {theme} = useAppTheme()
  const {goBack, push} = useNavigationStore.getState()

  const [preferred, setPreferred] = useSetting<string>(SETTINGS.preferred_language.key)
  const language = registryLanguage(preferred) ?? phoneLanguage()
  const sttModel = STTModelManager.findModelForLanguage(language)
  const ttsCode = language.split("-")[0]
  const ttsSpeaks = TTSModelManager.getAvailableLanguages().some((l) => l.code === ttsCode)

  const [sttRow, setSttRow] = useState<LanguageRow | null>(null)
  const [ttsRow, setTtsRow] = useState<LanguageRow | null>(null)
  const [wakeWordRows, setWakeWordRows] = useState<LanguageRow[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [statuses, setStatuses] = useState<Partial<Record<DownloadStatus["kind"], DownloadStatus>>>(() => {
    const status = offlineSpeechModelService.getStatus()
    return status ? {[status.kind]: status} : {}
  })

  const refresh = useCallback(async () => {
    const [stt, tts, wakeWord] = await Promise.all([
      sttModel ? STTModelManager.getLanguageInfo(sttModel.code) : null,
      ttsSpeaks ? TTSModelManager.getLanguageInfo(ttsCode) : null,
      WakeWordModelManager.getInfo(),
    ])
    setSttRow(stt && {...stt, displayName: languageName(language)})
    setTtsRow(tts && {...tts, displayName: languageName(language)})
    setWakeWordRows([wakeWord])
    setIsLoading(false)
  }, [language, sttModel, ttsSpeaks, ttsCode])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(
    () =>
      offlineSpeechModelService.subscribe((status) => {
        if (!status) return
        setStatuses((current) => ({...current, [status.kind]: status}))
        if (status.stage === "complete" || status.stage === "failed") void refresh()
      }),
    [refresh],
  )

  const inProgress = (status?: DownloadStatus) =>
    status?.stage === "downloading" || status?.stage === "extracting" ? status : undefined
  const progressFor = (status: DownloadStatus | undefined, stage: DownloadStatus["stage"]) =>
    status?.stage === stage ? status.percent : 0

  /** A tap on a model row downloads it again after a failure; the models otherwise follow the language. */
  const retry = (kind: "stt" | "tts") => {
    const ensure =
      kind === "stt" ? offlineSpeechModelService.ensureSttModel() : offlineSpeechModelService.ensureTtsModel()
    ensure
      .catch((error: Error) =>
        showAlert(translate("settings:speechModelDownloadFailed"), error?.message ?? "", [
          {text: translate("common:ok")},
        ]),
      )
      .finally(() => void refresh())
  }

  const handlePickWakeWord = async () => {
    if (inProgress(statuses.wakeword)) return
    const info = await WakeWordModelManager.getInfo()
    if (!info.downloaded) {
      try {
        await offlineSpeechModelService.downloadWakeWordModel()
      } catch (error: any) {
        showAlert(
          translate("settings:speechModelDownloadFailed"),
          error?.message ?? translate("settings:wakeWordModelDownloadFailedMessage"),
          [{text: translate("common:ok")}],
        )
      } finally {
        void refresh()
      }
      return
    }
    showAlert(translate("settings:wakeWordModelDeleteTitle"), translate("settings:wakeWordModelDeleteMessage"), [
      {text: translate("common:cancel"), style: "cancel"},
      {
        text: translate("common:delete"),
        style: "destructive",
        onPress: async () => {
          try {
            await WakeWordModelManager.deleteModel()
          } finally {
            void refresh()
          }
        },
      },
    ])
  }

  const modelSection = (kind: "stt" | "tts", title: string, row: LanguageRow | null, current: string) => {
    if (!row) {
      return (
        <Group title={title}>
          <View style={{padding: theme.spacing.s4}}>
            <Text text={translate("settings:noOnDeviceModel", {name: languageName(language)})} />
          </View>
        </Group>
      )
    }
    const status = inProgress(statuses[kind])
    return (
      <LanguageSelector
        title={title}
        languages={[row]}
        currentLanguage={current}
        downloadingLanguage={status?.languageCode}
        downloadPercent={progressFor(status, "downloading")}
        extractionPercent={progressFor(status, "extracting")}
        onPickLanguage={() => retry(kind)}
        formatBytes={(b) => STTModelManager.formatBytes(b)}
      />
    )
  }

  return (
    <Screen preset="fixed">
      <Header
        title={translate("settings:speechSettings")}
        leftIcon="chevron-left"
        onLeftPress={() => goBack()}
        titleMode="flex"
        titleStyle={{textAlign: "left", paddingLeft: theme.spacing.s3}}
      />

      <ScrollView className="pt-6 px-6 -mx-6">
        <RouteButton
          label={translate("settings:language")}
          subtitle={
            registryLanguage(preferred)
              ? languageName(preferred)
              : translate("settings:phoneLanguage", {name: languageName(phoneLanguage())})
          }
          onPress={() => push("/miniapps/settings/language")}
        />
        <Text text={translate("settings:languageFooter")} size="xs" style={{marginTop: theme.spacing.s2}} />

        <Spacer height={theme.spacing.s6} />

        {isLoading ? (
          <ActivityIndicator size="large" color={theme.colors.foreground} />
        ) : (
          <>
            {modelSection(
              "stt",
              translate("settings:speechRecognitionModel"),
              sttRow,
              STTModelManager.getCurrentLanguage(),
            )}
            <Spacer height={theme.spacing.s6} />
            {modelSection("tts", translate("settings:voiceModel"), ttsRow, TTSModelManager.getCurrentLanguage())}
            <Spacer height={theme.spacing.s6} />
            <LanguageSelector
              title={translate("settings:wakeWordModel")}
              languages={wakeWordRows}
              currentLanguage=""
              downloadingLanguage={inProgress(statuses.wakeword)?.languageCode}
              downloadPercent={progressFor(statuses.wakeword, "downloading")}
              extractionPercent={progressFor(statuses.wakeword, "extracting")}
              onPickLanguage={handlePickWakeWord}
              formatBytes={(b) => STTModelManager.formatBytes(b)}
              downloadedHint={translate("settings:wakeWordModelDownloadedHint")}
            />
            <Spacer height={theme.spacing.s10} />
          </>
        )}
      </ScrollView>
    </Screen>
  )
}
