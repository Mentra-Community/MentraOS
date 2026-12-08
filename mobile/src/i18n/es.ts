import en, {type TranslationResource} from "./en"

const es = {
  ...en,
  common: {
    ok: "OK",
    cancel: "Cancelar",
    back: "Volver",
    logOut: "Cerrar sesión",
  },
  welcomeScreen: {
    postscript:
      "psst — Esto probablemente no es cómo se va a ver tu app. (A menos que tu diseñador te haya enviado estas pantallas, y en ese caso, ¡lánzalas en producción!)",
    readyForLaunch: "Tu app, casi lista para su lanzamiento",
    exciting: "(¡ohh, esto es emocionante!)",
    letsGo: "¡Vamos!",
  },
  errorScreen: {
    title: "¡Algo salió mal!",
    friendlySubtitle:
      "Esta es la pantalla que verán tus usuarios en producción cuando haya un error. Vas a querer personalizar este mensaje (que está ubicado en `app/i18n/es.ts`) y probablemente también su diseño (`app/screens/ErrorScreen`). Si quieres eliminarlo completamente, revisa `app/app.tsx` y el componente <ErrorBoundary>.",
    reset: "REINICIA LA APP",
    traceTitle: "Error desde %{name}",
  },
  emptyStateComponent: {
    generic: {
      heading: "Muy vacío... muy triste",
      content:
        "No se han encontrado datos por el momento. Intenta darle clic en el botón para refrescar o recargar la app.",
      button: "Intentemos de nuevo",
    },
  },

  errors: {
    invalidEmail: "Email inválido.",
  },
  loginScreen: {
    logIn: "Iniciar sesión",
    enterDetails:
      "Ingresa tus datos a continuación para desbloquear información ultra secreta. Nunca vas a adivinar lo que te espera al otro lado. O quizás si lo harás; la verdad no hay mucha ciencia alrededor.",
    emailFieldLabel: "Email",
    passwordFieldLabel: "Contraseña",
    emailFieldPlaceholder: "Ingresa tu email",
    passwordFieldPlaceholder: "Contraseña super secreta aquí",
    tapToLogIn: "¡Presiona acá para iniciar sesión!",
    hint: "Consejo: puedes usar cualquier email y tu contraseña preferida :)",
  },
  home: {
    developmentBuild: "Versión de desarrollo",
    pairAgain: "Emparejar de nuevo",
    connectedToAnotherPhone: "Conectadas a otro teléfono",
    takeBackHint: "Pulsa el botón de encendido 3 veces para usarlas aquí.",
    hardwareIncompatible: "Hardware Incompatible",
    hardwareIncompatibleMessage:
      "{{app}} requiere hardware que no está disponible en tus lentes conectados: {{missing}}",
  },
  settings: {
    ...en.settings,
    forgetGlassesWhilePairing:
      "El emparejamiento Bluetooth está en curso. Acepta o cierra primero el diálogo de emparejamiento del sistema y luego intenta desvincular las gafas de nuevo.",
  },
  pairing: {
    ...en.pairing,
    livePairingScanTitle: "Pon tus gafas en modo de emparejamiento",
    livePairingScanInstructions:
      "Enciende tus gafas y luego pulsa el botón de encendido tres veces para entrar en modo de emparejamiento.",
    livePairingScanBody: "Pulsa el botón de encendido 3 veces para entrar en modo de emparejamiento.",
    livePairingScanSearching: "Buscando tus gafas",
    pairingModeAlertTitle: "Tus gafas están en modo de emparejamiento",
    pairingModeAlertBody: "Pulsa el botón de encendido 3 veces para salir.",
    nearbyNotInPairingModeHint:
      "Se encontraron gafas Mentra Live cerca, pero no están en modo de emparejamiento. Pulsa el botón de encendido 3 veces y vuelve a intentarlo.",
    pairingCodeLabel: "Código {{code}}",
    legacyFirmwareLabel: "Firmware heredado",
    livePairingModeInfo: "Pulsa el botón de encendido 3 veces para entrar en modo de emparejamiento.",
    noGlassesFoundHint: "Asegúrate de pulsar el botón de encendido 3 veces y vuelve a intentarlo.",
  },
  onboarding: {
    ...en.onboarding,
    btClassicStep1: "Toca Abrir Ajustes",
    btClassicStep2: "Toca Bluetooth",
    btClassicStep3: 'Toca "{{name}}" en Mis dispositivos u Otros dispositivos',
    btClassicStep4: 'Vuelve a la app cuando diga "Conectado"',
    forgetIosPairingTitle: "Olvida el emparejamiento anterior",
    forgetIosPairingSubtitle: "Elimina el emparejamiento Bluetooth guardado en tu iPhone para continuar.",
    forgetIosPairingStep1: "Abre Ajustes y toca Bluetooth.",
    forgetIosPairingStep2: "Toca ⓘ junto a {{name}} y luego toca Omitir este dispositivo.",
    forgetIosPairingStep3: "Vuelve a la Mentra App para emparejar de nuevo.",
  },
  demoNavigator: {
    componentsTab: "Componentes",
    debugTab: "Debug",
    communityTab: "Comunidad",
    podcastListTab: "Podcasts",
  },
  demoCommunityScreen: {
    title: "Conecta con la comunidad",
    tagLine:
      "Únete a la comunidad React Native con los ingenieros de Infinite Red y mejora con nosotros tus habilidades para el desarrollo de apps.",
    joinUsOnSlackTitle: "Únete a nosotros en Slack",
    joinUsOnSlack:
      "¿Quieres conectar con desarrolladores de React Native de todo el mundo? Únete a la conversación en nuestra comunidad de Slack. Nuestra comunidad, que crece día a día, es un espacio seguro para hacer preguntas, aprender de los demás y ampliar tu red.",
    joinSlackLink: "Únete a la comunidad de Slack",
    makeIgniteEvenBetterTitle: "Haz que Ignite sea aún mejor",
    makeIgniteEvenBetter:
      "¿Tienes una idea para hacer que Ignite sea aún mejor? ¡Nos encantaría escucharla! Estamos siempre buscando personas que quieran ayudarnos a construir las mejores herramientas para React Native. Únete a nosotros en GitHub para ayudarnos a construir el futuro de Ignite.",
    contributeToIgniteLink: "Contribuir a Ignite",
    theLatestInReactNativeTitle: "Lo último en el mundo de React Native",
    theLatestInReactNative: "Estamos aquí para mantenerte al día con todo lo que React Native tiene para ofrecer.",
    reactNativeRadioLink: "React Native Radio",
    reactNativeNewsletterLink: "Newsletter de React Native",
    reactNativeLiveLink: "React Native Live",
    chainReactConferenceLink: "Conferencia Chain React",
    hireUsTitle: "Trabaja con Infinite Red en tu próximo proyecto",
    hireUs:
      "Ya sea para gestionar un proyecto de inicio a fin o educación a equipos a través de nuestros cursos y capacitación práctica, Infinite Red puede ayudarte en casi cualquier proyecto de React Native.",
    hireUsLink: "Envíanos un mensaje",
  },
  demoShowroomScreen: {
    jumpStart: "Componentes para comenzar tu proyecto",
    lorem2Sentences:
      "Nulla cupidatat deserunt amet quis aliquip nostrud do adipisicing. Adipisicing excepteur elit laborum Lorem adipisicing do duis.",
    demoHeaderTxExample: "Yay",
    demoViaTxProp: "A través de el atributo `tx`",
    demoViaSpecifiedTxProp: "A través de el atributo específico `{{prop}}Tx`",
  },
  demoDebugScreen: {
    howTo: "CÓMO HACERLO",
    title: "Debug",
    tagLine:
      "Felicidades, aquí tienes una propuesta de arquitectura y base de código avanzada para una app en React Native. ¡Disfrutalos!",
    reactotron: "Enviar a Reactotron",
    reportBugs: "Reportar errores",
    demoList: "Lista demo",
    demoPodcastList: "Lista demo de podcasts",
    androidReactotronHint:
      "Si esto no funciona, asegúrate de que la app de escritorio de Reactotron se esté ejecutando, corre adb reverse tcp:9090 tcp:9090 desde tu terminal, y luego recarga la app.",
    iosReactotronHint:
      "Si esto no funciona, asegúrate de que la app de escritorio de Reactotron se esté ejecutando, y luego recarga la app.",
    macosReactotronHint:
      "Si esto no funciona, asegúrate de que la app de escritorio de Reactotron se esté ejecutando, y luego recarga la app.",
    webReactotronHint:
      "Si esto no funciona, asegúrate de que la app de escritorio de Reactotron se esté ejecutando, y luego recarga la app.",
    windowsReactotronHint:
      "Si esto no funciona, asegúrate de que la app de escritorio de Reactotron se esté ejecutando, y luego recarga la app.",
  },
  demoPodcastListScreen: {
    title: "Episodios de React Native Radio",
    onlyFavorites: "Mostrar solo favoritos",
    favoriteButton: "Favorito",
    unfavoriteButton: "No favorito",
    accessibility: {
      cardHint:
        "Haz doble clic para escuchar el episodio. Haz doble clic y mantén presionado para {{action}} este episodio.",
      switch: "Activa para mostrar solo favoritos",
      favoriteAction: "Cambiar a favorito",
      favoriteIcon: "Episodio no favorito",
      unfavoriteIcon: "Episodio favorito",
      publishLabel: "Publicado el {{date}}",
      durationLabel: "Duración: {{hours}} horas {{minutes}} minutos {{seconds}} segundos",
    },
    noFavoritesEmptyState: {
      heading: "Esto está un poco vacío",
      content:
        "No se han agregado episodios favoritos todavía. ¡Presiona el corazón dentro de un episodio para agregarlo a tus favoritos!",
    },
  },
  phoneCamera: {
    defaultTitle: "Escanear código QR",
    defaultHint: "Apunta la cámara a un código QR",
    checkingPermission: "Comprobando permiso de cámara\u2026",
    permissionTitle: "Se necesita acceso a la cámara",
    permissionBody: "Necesitamos tu cámara para escanear códigos QR. Solo se usa mientras esta pantalla está abierta.",
    grantAccess: "Permitir acceso a la cámara",
    openSettings: "Abrir ajustes",
    permissionDeniedTitle: "Permiso denegado",
    permissionDeniedBody: "Activa el acceso a la cámara en Ajustes para escanear códigos QR.",
  },
  profileSettings: {
    ...en.profileSettings,
    workspaceName: "Nombre",
    workspaceUrl: "URL de la organización",
    mentraWorkspace: "Mentra",
  },
  versionCheck: {
    ...en.versionCheck,
    managedUpdateDescription:
      "Esta versión de la app Mentra ya no es compatible con {{name}}. Las actualizaciones las distribuye la gestión de dispositivos de tu organización. Contacta con tu administrador de TI para actualizar.",
    contactSupport: "Contactar con soporte",
  },
  workspace: {
    or: "o",
    title: "Inicio de sesión de la organización",
    heading: "Conéctate a tu organización",
    description: "Introduce la dirección que te dio tu administrador de TI.",
    connectAction: "Inicia sesión en tu organización",
    urlLabel: "Dirección de la organización",
    urlPlaceholder: "empresa.ejemplo.com",
    urlHelper: "Ejemplo: empresa.ejemplo.com",
    unknownResolutionError: "No pudimos cargar esta organización. Inténtalo de nuevo.",
    notFoundError:
      "No encontramos una organización de Mentra en esa dirección. Revisa la dirección o consulta a tu administrador de TI.",
    configurationError:
      "No se pudo verificar esta organización. Pide a tu administrador de TI que revise su configuración.",
    confirmTitle: "Confirmar organización",
    candidateExpired: "Esta confirmación caducó. Vuelve a introducir la dirección de tu organización.",
    enterAnotherUrl: "Introducir dirección de la organización",
    connectTo: "Conectar con {{name}}",
    continueTo: "Continuar con {{name}}",
    workspaceLabel: "Organización",
    cloudSwitchTitle: "¿Cambiar de backend?",
    cloudSwitchMessage:
      "Cambiar a otro Core cierra tu sesión. Tu configuración se conserva para cuando vuelvas a iniciar sesión en esta cuenta.",
    cloudSwitchConfirm: "Cerrar sesión y cambiar",
    cloudResetTitle: "¿Volver al backend predeterminado?",
    cloudResetMessage: "Esto cierra tu sesión.",
    signInLabel: "Inicio de sesión",
    microsoftOrganizationAccount: "Cuenta de organización de Microsoft",
    mentraAccount: "Cuenta de Mentra",
    confirmDescription:
      "Al continuar, esta organización se convierte en tu despliegue activo de Mentra. Sus servicios y políticas se aplican antes de iniciar sesión.",
    signInDescription: "Continúa con la cuenta configurada para esta organización.",
    continueWithMicrosoft: "Continuar con Microsoft",
    returnToMentra: "Volver a Mentra",
    change: "Cambiar",
    noActiveWorkspace: "No hay ninguna organización activa.",
    signInFailedTitle: "Error al iniciar sesión",
    signInFailedDescription:
      "Microsoft no pudo iniciar tu sesión en esta organización. Inténtalo de nuevo o contacta con tu equipo de TI.",
  },
  miniappAge: {
    askTitle: "¿Cuántos años tienes?",
    askMessage:
      "Algunas miniapps están clasificadas para mayores. Guardamos tu respuesta en tu cuenta de Mentra y nunca la compartimos con las miniapps.",
    agePlaceholder: "Tu edad",
    invalidAge: "Escribe tu edad con un número.",
    continue: "Continuar",
    restrictedTitle: "{{name}} está clasificada para {{rating}}.",
    restrictedMessage: "No está disponible para tu edad.",
    unavailableTitle: "No pudimos comprobar tu edad",
    unavailableMessage: "Conéctate a internet y vuelve a intentarlo.",
  },
  miniappInstall: {
    fromLocalNetwork: "Desde tu red local\n{{address}}",
    install: "Instalar",
    from: "De {{host}}",
    nameWithRating: "{{name}} · {{rating}}",
    replaces: "Reemplaza la {{name}} que tienes ahora.",
    opening: "Abriendo miniapp…",
    installed: "{{name}} está en tu pantalla de inicio",
    installing: "Instalando {{name}}…",
    failedTitle: "No se pudo instalar esta miniapp",
    notALink: "Esto no es un enlace a una miniapp.",
    notAMiniapp: "{{host}} no ofrece una miniapp.",
    domainMismatch: "El nombre de esta miniapp no coincide con su sitio web.",
    unavailable: "Esta miniapp no está disponible.",
    needsNewerApp: "{{name}} necesita una versión más reciente de la Mentra App.",
    needsNewerAppUnnamed: "Esta miniapp necesita una versión más reciente de la Mentra App.",
    needsGlasses: "Necesita unas gafas con {{features}}.",
    featuresAnd: "{{first}} y {{last}}",
    featureCamera: "una cámara",
    featureDisplay: "una pantalla",
    featureMicrophone: "un micrófono",
    featureSpeaker: "un altavoz",
    featureMotion: "un sensor de movimiento",
    featureButton: "un botón",
    featureLight: "una luz",
    featureWifi: "Wi-Fi",
    accessDenied: "{{host}} no permitió que tu cuenta de Mentra instale esta miniapp.",
    network: "No se pudo conectar con {{host}}. Revisa tu conexión e inténtalo de nuevo.",
    integrity: "Los archivos de esta miniapp no coinciden con lo que describe su sitio web. Inténtalo más tarde.",
    signatureInvalid: "No se pudo verificar la firma de esta miniapp, así que no se instaló.",
    directoryUnavailable: "No se pudo conectar con la Mentra Miniapp Store. Revisa tu conexión e inténtalo de nuevo.",
    failed: "Algo salió mal. Inténtalo de nuevo.",
    addTitle: "Añadir una miniapp",
    addBody: "Instala una miniapp desde su código QR o su enlace. Verás de dónde viene antes de instalarla.",
    scanLabel: "Escanear un código QR",
    scanSubtitle: "El código QR de una miniapp o su código de la Mentra Miniapp Store",
    scanTitle: "Escanea el código QR de una miniapp",
    scanHint: "Apunta la cámara al código QR de la miniapp",
    pasteLabel: "Pegar una URL",
    pastePlaceholder: "https://notes.example.com/",
    pasteSubtitle: "La URL de una miniapp, o su enlace de la Mentra Miniapp Store",
    continue: "Continuar",
    homeLink: "Añadir una miniapp",
  },
  login: {
    ...en.login,
    linkSignInTitle: "¿Iniciar sesión con este enlace?",
    linkSignInMessage: "Este enlace inicia sesión como {{email}}. Continúa solo si es tu cuenta.",
    linkSignInSwitchMessage:
      "Has iniciado sesión como {{current}}. Este enlace inicia sesión como {{email}} en su lugar. Continúa solo si es tu cuenta.",
    linkSignInSwitchUnknownMessage:
      "Has iniciado sesión en otra cuenta. Este enlace inicia sesión como {{email}} en su lugar. Continúa solo si es tu cuenta.",
    linkSignInContinue: "Iniciar sesión",
  },
} satisfies TranslationResource

export default es
