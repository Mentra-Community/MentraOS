import en, {type TranslationResource} from "./en"

const ja = {
  ...en,
  common: {
    ok: "OK",
    cancel: "キャンセル",
    back: "戻る",
    logOut: "ログアウト",
  },
  welcomeScreen: {
    postscript:
      "注目！ — このアプリはお好みの見た目では無いかもしれません(デザイナーがこのスクリーンを送ってこない限りは。もしそうなら公開しちゃいましょう！)",
    readyForLaunch: "このアプリはもう少しで公開できます！",
    exciting: "(楽しみですね！)",
    letsGo: "レッツゴー！",
  },
  errorScreen: {
    title: "問題が発生しました",
    friendlySubtitle:
      "本番では、エラーが投げられた時にこのページが表示されます。もし使うならこのメッセージに変更を加えてください(`app/i18n/jp.ts`)レイアウトはこちらで変更できます(`app/screens/ErrorScreen`)。もしこのスクリーンを取り除きたい場合は、`app/app.tsx`にある<ErrorBoundary>コンポーネントをチェックしてください",
    reset: "リセット",
    traceTitle: "エラーのスタック: %{name}",
  },
  emptyStateComponent: {
    generic: {
      heading: "静かだ...悲しい。",
      content: "データが見つかりません。ボタンを押してアプリをリロード、またはリフレッシュしてください。",
      button: "もう一度やってみよう",
    },
  },

  errors: {
    invalidEmail: "有効なメールアドレスを入力してください.",
  },
  loginScreen: {
    logIn: "ログイン",
    enterDetails:
      "ここにあなたの情報を入力してトップシークレットをアンロックしましょう。何が待ち構えているか予想もつかないはずです。はたまたそうでも無いかも - ロケットサイエンスほど複雑なものではありません。",
    emailFieldLabel: "メールアドレス",
    passwordFieldLabel: "パスワード",
    emailFieldPlaceholder: "メールアドレスを入力してください",
    passwordFieldPlaceholder: "パスワードを入力してください",
    tapToLogIn: "タップしてログインしよう！",
    hint: "ヒント: お好みのメールアドレスとパスワードを使ってください :)",
  },
  home: {
    developmentBuild: "開発ビルド",
    pairAgain: "もう一度ペアリング",
    connectedToAnotherPhone: "別のスマートフォンに接続中",
    hardwareIncompatible: "ハードウェア非対応",
    hardwareIncompatibleMessage: "{{app}}は接続されたグラスで利用できないハードウェアが必要です: {{missing}}",
  },
  settings: {
    ...en.settings,
    forgetGlassesWhilePairing:
      "Bluetoothのペアリング中です。先にシステムのペアリングダイアログを承認または閉じてから、もう一度グラスのペアリング解除をお試しください。",
  },
  pairing: {
    ...en.pairing,
    livePairingScanTitle: "グラスをペアリングモードにしてください",
    livePairingScanInstructions: "グラスの電源を入れてから、電源ボタンを3回押してペアリングモードにします。",
    livePairingScanBody: "電源ボタンを3回押して、ペアリングモードにします。",
    livePairingScanSearching: "グラスを探しています",
    pairingModeAlertTitle: "グラスはペアリングモードです",
    pairingModeAlertBody: "終了するには電源ボタンを3回押してください。",
    nearbyNotInPairingModeHint:
      "近くにMentra Liveが見つかりましたが、ペアリングモードではありません。電源ボタンを3回押してから、もう一度お試しください。",
    pairingCodeLabel: "コード {{code}}",
    legacyFirmwareLabel: "レガシーファームウェア",
    livePairingModeInfo: "電源ボタンを3回押して、ペアリングモードにします。",
    noGlassesFoundHint: "電源ボタンを3回押してから、もう一度お試しください。",
  },
  onboarding: {
    ...en.onboarding,
    btClassicStep1: "「設定を開く」をタップ",
    btClassicStep2: "「Bluetooth」をタップ",
    btClassicStep3: "「マイデバイス」または「その他のデバイス」の「{{name}}」をタップ",
    btClassicStep4: "「接続済み」と表示されたらアプリに戻る",
    forgetIosPairingTitle: "以前のペアリングを削除",
    forgetIosPairingSubtitle: "続行するには、iPhoneに保存されているBluetoothペアリングを削除してください。",
    forgetIosPairingStep1: "設定を開き、Bluetoothをタップします。",
    forgetIosPairingStep2: "{{name}}の横にあるⓘをタップし、「このデバイスの登録を解除」をタップします。",
    forgetIosPairingStep3: "Mentra Appに戻って、もう一度ペアリングします。",
  },
  demoNavigator: {
    componentsTab: "コンポーネント",
    debugTab: "デバッグ",
    communityTab: "コミュニティ",
    podcastListTab: "ポッドキャスト",
  },
  demoCommunityScreen: {
    title: "コミュニティと繋がろう",
    tagLine:
      "Infinite RedのReact Nativeエンジニアコミュニティに接続して、一緒にあなたのアプリ開発をレベルアップしましょう！",
    joinUsOnSlackTitle: "私たちのSlackに参加しましょう",
    joinUsOnSlack:
      "世界中のReact Nativeエンジニアと繋がりたいを思いませんか？Infinite RedのコミュニティSlackに参加しましょう！私達のコミュニティは安全に質問ができ、お互いから学び、あなたのネットワークを広げることができます。",
    joinSlackLink: "Slackコミュニティに参加する",
    makeIgniteEvenBetterTitle: "Igniteをより良くする",
    makeIgniteEvenBetter:
      "Igniteをより良くする為のアイデアはありますか? そうであれば聞きたいです！ 私たちはいつでも最良のReact Nativeのツールを開発する為に助けを求めています。GitHubで私たちと一緒にIgniteの未来を作りましょう。",
    contributeToIgniteLink: "Igniteにコントリビュートする",
    theLatestInReactNativeTitle: "React Nativeの今",
    theLatestInReactNative: "React Nativeの現在をあなたにお届けします。",
    reactNativeRadioLink: "React Native Radio",
    reactNativeNewsletterLink: "React Native Newsletter",
    reactNativeLiveLink: "React Native Live",
    chainReactConferenceLink: "Chain React Conference",
    hireUsTitle: "あなたの次のプロジェクトでInfinite Redと契約する",
    hireUs:
      "それがプロジェクト全体でも、チームにトレーニングをしてあげたい時でも、Infinite RedはReact Nativeのことであればなんでもお手伝いができます。",
    hireUsLink: "メッセージを送る",
  },
  demoShowroomScreen: {
    jumpStart: "あなたのプロジェクトをスタートさせるコンポーネントです！",
    lorem2Sentences:
      "Nulla cupidatat deserunt amet quis aliquip nostrud do adipisicing. Adipisicing excepteur elit laborum Lorem adipisicing do duis.",
    demoHeaderTxExample: "Yay",
    demoViaTxProp: "`tx`から",
    demoViaSpecifiedTxProp: "`{{prop}}Tx`から",
  },
  demoDebugScreen: {
    howTo: "ハウツー",
    title: "デバッグ",
    tagLine:
      "おめでとうございます、あなたはとてもハイレベルなReact Nativeのテンプレートを使ってます。このボイラープレートを活用してください！",
    reactotron: "Reactotronに送る",
    reportBugs: "バグをレポートする",
    demoList: "デモリスト",
    demoPodcastList: "デモのポッドキャストリスト",
    androidReactotronHint:
      "もし動かなければ、Reactotronのデスクトップアプリが実行されていることを確認して, このコマンドをターミナルで実行した後、アプリをアプリをリロードしてください。 adb reverse tcp:9090 tcp:9090",
    iosReactotronHint:
      "もし動かなければ、Reactotronのデスクトップアプリが実行されていることを確認して、アプリをリロードしてください。",
    macosReactotronHint:
      "もし動かなければ、Reactotronのデスクトップアプリが実行されていることを確認して、アプリをリロードしてください。",
    webReactotronHint:
      "もし動かなければ、Reactotronのデスクトップアプリが実行されていることを確認して、アプリをリロードしてください。",
    windowsReactotronHint:
      "もし動かなければ、Reactotronのデスクトップアプリが実行されていることを確認して、アプリをリロードしてください。",
  },
  demoPodcastListScreen: {
    title: "React Native Radioのエピソード",
    onlyFavorites: "お気に入り表示",
    favoriteButton: "お気に入り",
    unfavoriteButton: "お気に入りを外す",
    accessibility: {
      cardHint: "ダブルタップで再生します。 ダブルタップと長押しで {{action}}",
      switch: "スイッチオンでお気に入りを表示する",
      favoriteAction: "お気に入りの切り替え",
      favoriteIcon: "お気に入りのエピソードではありません",
      unfavoriteIcon: "お気に入りのエピソードです",
      publishLabel: "公開日 {{date}}",
      durationLabel: "再生時間: {{hours}} 時間 {{minutes}} 分 {{seconds}} 秒",
    },
    noFavoritesEmptyState: {
      heading: "どうやら空っぽのようですね",
      content:
        "お気に入りのエピソードがまだありません。エピソードにあるハートマークにタップして、お気に入りに追加しましょう！",
    },
  },
  phoneCamera: {
    defaultTitle: "QRコードをスキャン",
    defaultHint: "カメラをQRコードに向けてください",
    checkingPermission: "カメラの許可を確認しています\u2026",
    permissionTitle: "カメラへのアクセスが必要です",
    permissionBody: "QRコードのスキャンにカメラを使います。この画面を開いている間だけ使用します。",
    grantAccess: "カメラへのアクセスを許可",
    openSettings: "設定を開く",
    permissionDeniedTitle: "許可が拒否されました",
    permissionDeniedBody: "QRコードをスキャンするには、設定でカメラへのアクセスを有効にしてください。",
  },
  profileSettings: {
    ...en.profileSettings,
    workspaceName: "名前",
    workspaceUrl: "組織URL",
    mentraWorkspace: "Mentra",
  },
  versionCheck: {
    ...en.versionCheck,
    managedUpdateDescription:
      "このバージョンのMentraアプリは{{name}}ではサポートされなくなりました。アップデートは組織のデバイス管理から配信されます。アップデートするにはIT管理者に連絡してください。",
    contactSupport: "サポートに連絡",
  },
  workspace: {
    or: "または",
    title: "組織サインイン",
    heading: "組織に接続",
    description: "IT管理者から提供されたアドレスを入力してください。",
    connectAction: "組織にサインイン",
    urlLabel: "組織のアドレス",
    urlPlaceholder: "company.example.com",
    urlHelper: "例: company.example.com",
    unknownResolutionError: "この組織を読み込めませんでした。もう一度お試しください。",
    notFoundError:
      "そのアドレスにMentra組織が見つかりませんでした。アドレスを確認するか、IT管理者にお問い合わせください。",
    configurationError: "この組織を検証できませんでした。IT管理者に設定の確認を依頼してください。",
    confirmTitle: "組織の確認",
    candidateExpired: "この確認は期限切れです。組織のアドレスをもう一度入力してください。",
    enterAnotherUrl: "組織のアドレスを入力",
    connectTo: "{{name}}に接続",
    continueTo: "{{name}}へ進む",
    workspaceLabel: "組織",
    cloudSwitchTitle: "バックエンドを変更しますか？",
    cloudSwitchMessage:
      "別のCoreに切り替えるとサインアウトされます。設定は、このアカウントに再びサインインするときのために保持されます。",
    cloudSwitchConfirm: "サインアウトして切り替える",
    cloudResetTitle: "デフォルトのバックエンドに戻しますか？",
    cloudResetMessage: "サインアウトされます。",
    signInLabel: "サインイン",
    microsoftOrganizationAccount: "Microsoft組織アカウント",
    mentraAccount: "Mentraアカウント",
    confirmDescription:
      "続行すると、この組織がアクティブなMentraデプロイメントになります。サインイン前からそのサービスとポリシーが適用されます。",
    signInDescription: "この組織に設定されたアカウントで続行してください。",
    continueWithMicrosoft: "Microsoftで続行",
    returnToMentra: "Mentraに戻る",
    change: "変更",
    noActiveWorkspace: "アクティブな組織はありません。",
    signInFailedTitle: "サインインに失敗しました",
    signInFailedDescription:
      "Microsoftでこの組織にサインインできませんでした。もう一度試すか、ITチームにお問い合わせください。",
  },
  miniappAge: {
    askTitle: "年齢を教えてください",
    askMessage:
      "一部のminiappには年齢制限があります。回答はMentraアカウントに保存され、miniappと共有されることはありません。",
    agePlaceholder: "年齢",
    invalidAge: "年齢を数字で入力してください。",
    continue: "続ける",
    restrictedTitle: "{{name}}は{{rating}}向けです。",
    restrictedMessage: "お客様の年齢ではご利用いただけません。",
    unavailableTitle: "年齢を確認できませんでした",
    unavailableMessage: "インターネットに接続して、もう一度お試しください。",
  },
  miniappInstall: {
    fromLocalNetwork: "ローカルネットワークから\n{{address}}",
    install: "インストール",
    from: "{{host}}から",
    nameWithRating: "{{name}} · {{rating}}",
    replaces: "今お使いの{{name}}と置き換わります。",
    opening: "miniappを開いています…",
    installed: "{{name}}をホーム画面に追加しました",
    installing: "{{name}}をインストールしています…",
    failedTitle: "このminiappをインストールできませんでした",
    notALink: "これはminiappへのリンクではありません。",
    notAMiniapp: "{{host}}はminiappを提供していません。",
    domainMismatch: "このminiappの名前がWebサイトと一致しません。",
    unavailable: "このminiappは利用できません。",
    needsNewerApp: "{{name}}を使うには新しいバージョンのMentra Appが必要です。",
    needsNewerAppUnnamed: "このminiappを使うには新しいバージョンのMentra Appが必要です。",
    needsGlasses: "{{features}}のあるグラスが必要です。",
    featuresAnd: "{{first}}と{{last}}",
    featureCamera: "カメラ",
    featureDisplay: "ディスプレイ",
    featureMicrophone: "マイク",
    featureSpeaker: "スピーカー",
    featureMotion: "モーションセンサー",
    featureButton: "ボタン",
    featureLight: "ライト",
    featureWifi: "Wi-Fi",
    accessDenied: "{{host}}は、お使いのMentraアカウントでのこのminiappのインストールを許可しませんでした。",
    network: "{{host}}に接続できませんでした。接続を確認して、もう一度お試しください。",
    integrity: "このminiappのファイルがWebサイトの説明と一致しません。しばらくしてからもう一度お試しください。",
    signatureInvalid: "このminiappの署名を確認できなかったため、インストールしませんでした。",
    directoryUnavailable: "Mentra Miniapp Storeに接続できませんでした。接続を確認して、もう一度お試しください。",
    failed: "問題が発生しました。もう一度お試しください。",
    addTitle: "miniappを追加",
    addBody:
      "QRコードかリンクからminiappをインストールします。インストールする前に、どこから提供されているかが表示されます。",
    scanLabel: "QRコードをスキャン",
    scanSubtitle: "miniappのQRコード、またはMentra Miniapp Storeのコード",
    scanTitle: "miniappのQRコードをスキャン",
    scanHint: "カメラをminiappのQRコードに向けてください",
    pasteLabel: "URLを貼り付け",
    pastePlaceholder: "https://notes.example.com/",
    pasteSubtitle: "miniappのURL、またはMentra Miniapp Storeのリンク",
    continue: "続ける",
    homeLink: "miniappを追加",
  },
  login: {
    ...en.login,
    linkSignInTitle: "このリンクでサインインしますか？",
    linkSignInMessage: "このリンクで {{email}} としてサインインします。ご自身のアカウントの場合のみ続行してください。",
    linkSignInSwitchMessage:
      "現在 {{current}} でサインインしています。このリンクでは代わりに {{email}} としてサインインします。ご自身のアカウントの場合のみ続行してください。",
    linkSignInSwitchUnknownMessage:
      "現在別のアカウントでサインインしています。このリンクでは代わりに {{email}} としてサインインします。ご自身のアカウントの場合のみ続行してください。",
    linkSignInContinue: "サインイン",
  },
} satisfies TranslationResource

export default ja
