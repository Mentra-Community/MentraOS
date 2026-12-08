import en, {type TranslationResource} from "./en"

const fr = {
  ...en,
  common: {
    ok: "OK !",
    cancel: "Annuler",
    back: "Retour",
    logOut: "Déconnexion",
  },
  welcomeScreen: {
    postscript:
      "psst  — Ce n'est probablement pas à quoi ressemble votre application. (À moins que votre designer ne vous ait donné ces écrans, dans ce cas, mettez la en prod !)",
    readyForLaunch: "Votre application, presque prête pour le lancement !",
    exciting: "(ohh, c'est excitant !)",
    letsGo: "Allons-y !",
  },
  errorScreen: {
    title: "Quelque chose s'est mal passé !",
    friendlySubtitle:
      "C'est l'écran que vos utilisateurs verront en production lorsqu'une erreur sera lancée. Vous voudrez personnaliser ce message (situé dans `app/i18n/fr.ts`) et probablement aussi la mise en page (`app/screens/ErrorScreen`). Si vous voulez le supprimer complètement, vérifiez `app/app.tsx` pour le composant <ErrorBoundary>.",
    reset: "RÉINITIALISER L'APPLICATION",
    traceTitle: "Erreur depuis %{name}",
  },
  emptyStateComponent: {
    generic: {
      heading: "Si vide... si triste",
      content:
        "Aucune donnée trouvée pour le moment. Essayez de cliquer sur le bouton pour rafraîchir ou recharger l'application.",
      button: "Essayons à nouveau",
    },
  },

  errors: {
    invalidEmail: "Adresse e-mail invalide.",
  },
  loginScreen: {
    logIn: "Se connecter",
    enterDetails:
      "Entrez vos informations ci-dessous pour débloquer des informations top secrètes. Vous ne devinerez jamais ce que nous avons en attente. Ou peut-être que vous le ferez ; ce n'est pas de la science spatiale ici.",
    emailFieldLabel: "E-mail",
    passwordFieldLabel: "Mot de passe",
    emailFieldPlaceholder: "Entrez votre adresse e-mail",
    passwordFieldPlaceholder: "Mot de passe super secret ici",
    tapToLogIn: "Appuyez pour vous connecter!",
    hint: "Astuce : vous pouvez utiliser n'importe quelle adresse e-mail et votre mot de passe préféré :)",
  },
  home: {
    developmentBuild: "Version de développement",
    pairAgain: "Appairer à nouveau",
    connectedToAnotherPhone: "Connectées à un autre téléphone",
    takeBackHint: "Appuyez 3 fois sur le bouton d’alimentation pour les utiliser ici.",
    hardwareIncompatible: "Matériel Incompatible",
    hardwareIncompatibleMessage:
      "{{app}} nécessite du matériel qui n'est pas disponible sur vos lunettes connectées : {{missing}}",
  },
  settings: {
    ...en.settings,
    forgetGlassesWhilePairing:
      "L'appairage Bluetooth est en cours. Acceptez ou fermez d'abord la boîte de dialogue d'appairage du système, puis essayez à nouveau de dissocier les lunettes.",
  },
  pairing: {
    ...en.pairing,
    livePairingScanTitle: "Mettez vos lunettes en mode d'appairage",
    livePairingScanInstructions:
      "Allumez vos lunettes, puis appuyez trois fois sur le bouton d'alimentation pour passer en mode d'appairage.",
    livePairingScanBody: "Appuyez 3 fois sur le bouton d'alimentation pour passer en mode d'appairage.",
    livePairingScanSearching: "Recherche de vos lunettes",
    pairingModeAlertTitle: "Vos lunettes sont en mode d'appairage",
    pairingModeAlertBody: "Appuyez 3 fois sur le bouton d'alimentation pour quitter.",
    nearbyNotInPairingModeHint:
      "Des lunettes Mentra Live à proximité ont été trouvées, mais elles ne sont pas en mode d'appairage. Appuyez 3 fois sur le bouton d'alimentation, puis réessayez.",
    pairingCodeLabel: "Code {{code}}",
    legacyFirmwareLabel: "Firmware hérité",
    livePairingModeInfo: "Appuyez 3 fois sur le bouton d'alimentation pour passer en mode d'appairage.",
    noGlassesFoundHint: "Assurez-vous d'avoir appuyé 3 fois sur le bouton d'alimentation, puis réessayez.",
  },
  onboarding: {
    ...en.onboarding,
    btClassicStep1: "Appuyez sur Ouvrir les réglages",
    btClassicStep2: "Appuyez sur Bluetooth",
    btClassicStep3: "Appuyez sur « {{name}} » sous Mes appareils ou Autres appareils",
    btClassicStep4: "Revenez à l'app lorsqu'il indique « Connecté »",
    forgetIosPairingTitle: "Oubliez l'ancien appairage",
    forgetIosPairingSubtitle: "Supprimez l'appairage Bluetooth enregistré sur votre iPhone pour continuer.",
    forgetIosPairingStep1: "Ouvrez Réglages, puis appuyez sur Bluetooth.",
    forgetIosPairingStep2: "Appuyez sur ⓘ à côté de {{name}}, puis sur Oublier cet appareil.",
    forgetIosPairingStep3: "Revenez à la Mentra App pour appairer à nouveau.",
  },
  demoNavigator: {
    componentsTab: "Composants",
    debugTab: "Débogage",
    communityTab: "Communauté",
    podcastListTab: "Podcasts",
  },
  demoCommunityScreen: {
    title: "Connectez-vous avec la communauté",
    tagLine:
      "Rejoignez la communauté d'ingénieurs React Native d'Infinite Red et améliorez votre développement d'applications avec nous !",
    joinUsOnSlackTitle: "Rejoignez-nous sur Slack",
    joinUsOnSlack:
      "Vous souhaitez vous connecter avec des ingénieurs React Native du monde entier ? Rejoignez la conversation dans la communauté Slack d'Infinite Red ! Notre communauté en pleine croissance est un espace sûr pour poser des questions, apprendre des autres et développer votre réseau.",
    joinSlackLink: "Rejoindre la communauté Slack",
    makeIgniteEvenBetterTitle: "Rendre Ignite encore meilleur",
    makeIgniteEvenBetter:
      "Vous avez une idée pour rendre Ignite encore meilleur ? Nous sommes heureux de l'entendre ! Nous cherchons toujours des personnes qui veulent nous aider à construire les meilleurs outils React Native. Rejoignez-nous sur GitHub pour nous aider à construire l'avenir d'Ignite.",
    contributeToIgniteLink: "Contribuer à Ignite",
    theLatestInReactNativeTitle: "Les dernières nouvelles de React Native",
    theLatestInReactNative: "Nous sommes là pour vous tenir au courant de tout ce que React Native a à offrir.",
    reactNativeRadioLink: "React Native Radio",
    reactNativeNewsletterLink: "React Native Newsletter",
    reactNativeLiveLink: "React Native Live",
    chainReactConferenceLink: "Conférence Chain React",
    hireUsTitle: "Engagez Infinite Red pour votre prochain projet",
    hireUs:
      "Que ce soit pour gérer un projet complet ou pour former des équipes à notre formation pratique, Infinite Red peut vous aider pour presque tous les projets React Native.",
    hireUsLink: "Envoyez-nous un message",
  },
  demoShowroomScreen: {
    jumpStart: "Composants pour démarrer votre projet !",
    lorem2Sentences:
      "Nulla cupidatat deserunt amet quis aliquip nostrud do adipisicing. Adipisicing excepteur elit laborum Lorem adipisicing do duis.",
    demoHeaderTxExample: "Yay",
    demoViaTxProp: "Via la propriété `tx`",
    demoViaSpecifiedTxProp: "Via la propriété `{{prop}}Tx` spécifiée",
  },
  demoDebugScreen: {
    howTo: "COMMENT FAIRE",
    title: "Débugage",
    tagLine:
      "Félicitations, vous avez un modèle d'application React Native très avancé ici. Profitez de cette base de code !",
    reactotron: "Envoyer à Reactotron",
    reportBugs: "Signaler des bugs",
    demoList: "Liste de démonstration",
    demoPodcastList: "Liste de podcasts de démonstration",
    androidReactotronHint:
      "Si cela ne fonctionne pas, assurez-vous que l'application de bureau Reactotron est en cours d'exécution, exécutez adb reverse tcp:9090 tcp:9090 à partir de votre terminal, puis rechargez l'application.",
    iosReactotronHint:
      "Si cela ne fonctionne pas, assurez-vous que l'application de bureau Reactotron est en cours d'exécution, puis rechargez l'application.",
    macosReactotronHint:
      "Si cela ne fonctionne pas, assurez-vous que l'application de bureau Reactotron est en cours d'exécution, puis rechargez l'application.",
    webReactotronHint:
      "Si cela ne fonctionne pas, assurez-vous que l'application de bureau Reactotron est en cours d'exécution, puis rechargez l'application.",
    windowsReactotronHint:
      "Si cela ne fonctionne pas, assurez-vous que l'application de bureau Reactotron est en cours d'exécution, puis rechargez l'application.",
  },
  demoPodcastListScreen: {
    title: "Épisodes de Radio React Native",
    onlyFavorites: "Afficher uniquement les favoris",
    favoriteButton: "Favori",
    unfavoriteButton: "Non favori",
    accessibility: {
      cardHint: "Double-cliquez pour écouter l'épisode. Double-cliquez et maintenez pour {{action}} cet épisode.",
      switch: "Activez pour afficher uniquement les favoris",
      favoriteAction: "Basculer en favori",
      favoriteIcon: "Épisode non favori",
      unfavoriteIcon: "Épisode favori",
      publishLabel: "Publié le {{date}}",
      durationLabel: "Durée : {{hours}} heures {{minutes}} minutes {{seconds}} secondes",
    },
    noFavoritesEmptyState: {
      heading: "C'est un peu vide ici",
      content:
        "Aucun favori n'a été ajouté pour le moment. Appuyez sur le cœur d'un épisode pour l'ajouter à vos favoris !",
    },
  },
  phoneCamera: {
    defaultTitle: "Scanner un code QR",
    defaultHint: "Pointez la caméra vers un code QR",
    checkingPermission: "Vérification de l'autorisation caméra\u2026",
    permissionTitle: "Accès à la caméra requis",
    permissionBody:
      "Nous avons besoin de votre caméra pour scanner des codes QR. Elle n'est utilisée que tant que cet écran est ouvert.",
    grantAccess: "Autoriser l'accès à la caméra",
    openSettings: "Ouvrir les réglages",
    permissionDeniedTitle: "Autorisation refusée",
    permissionDeniedBody: "Activez l'accès à la caméra dans les Réglages pour scanner des codes QR.",
  },
  profileSettings: {
    ...en.profileSettings,
    workspaceName: "Nom",
    workspaceUrl: "URL de l'organisation",
    mentraWorkspace: "Mentra",
  },
  versionCheck: {
    ...en.versionCheck,
    managedUpdateDescription:
      "Cette version de l'application Mentra n'est plus prise en charge par {{name}}. Les mises à jour sont distribuées par la gestion des appareils de votre organisation. Contactez votre administrateur informatique pour mettre à jour.",
    contactSupport: "Contacter l'assistance",
  },
  workspace: {
    or: "ou",
    title: "Connexion de l'organisation",
    heading: "Connectez-vous à votre organisation",
    description: "Saisissez l'adresse fournie par votre administrateur informatique.",
    connectAction: "Se connecter à votre organisation",
    urlLabel: "Adresse de l'organisation",
    urlPlaceholder: "entreprise.exemple.com",
    urlHelper: "Exemple : entreprise.exemple.com",
    unknownResolutionError: "Impossible de charger cette organisation. Réessayez.",
    notFoundError:
      "Aucune organisation Mentra n'a été trouvée à cette adresse. Vérifiez l'adresse ou demandez à votre administrateur informatique.",
    configurationError:
      "Cette organisation n'a pas pu être vérifiée. Demandez à votre administrateur informatique de vérifier sa configuration.",
    confirmTitle: "Confirmer l'organisation",
    candidateExpired: "Cette confirmation a expiré. Saisissez à nouveau l'adresse de votre organisation.",
    enterAnotherUrl: "Saisir l'adresse de l'organisation",
    connectTo: "Se connecter à {{name}}",
    continueTo: "Continuer vers {{name}}",
    workspaceLabel: "Organisation",
    cloudSwitchTitle: "Changer de backend ?",
    cloudSwitchMessage:
      "Passer à un autre Core vous déconnecte. Vos réglages sont conservés pour votre prochaine connexion à ce compte.",
    cloudSwitchConfirm: "Se déconnecter et changer",
    cloudResetTitle: "Revenir au backend par défaut ?",
    cloudResetMessage: "Cela vous déconnecte.",
    signInLabel: "Connexion",
    microsoftOrganizationAccount: "Compte d'organisation Microsoft",
    mentraAccount: "Compte Mentra",
    confirmDescription:
      "En continuant, cette organisation devient votre déploiement Mentra actif. Ses services et règles s'appliquent avant la connexion.",
    signInDescription: "Continuez avec le compte configuré pour cette organisation.",
    continueWithMicrosoft: "Continuer avec Microsoft",
    returnToMentra: "Revenir à Mentra",
    change: "Modifier",
    noActiveWorkspace: "Aucune organisation n'est active.",
    signInFailedTitle: "Échec de la connexion",
    signInFailedDescription:
      "Microsoft n'a pas pu vous connecter à cette organisation. Réessayez ou contactez votre équipe informatique.",
  },
  miniappAge: {
    askTitle: "Quel âge avez-vous ?",
    askMessage:
      "Certaines miniapps sont destinées à un public plus âgé. Nous gardons votre réponse avec votre compte Mentra et ne la partageons jamais avec les miniapps.",
    agePlaceholder: "Votre âge",
    invalidAge: "Indiquez votre âge en chiffres.",
    continue: "Continuer",
    restrictedTitle: "{{name}} est classée {{rating}}.",
    restrictedMessage: "Elle n'est pas disponible pour votre âge.",
    unavailableTitle: "Impossible de vérifier votre âge",
    unavailableMessage: "Connectez-vous à Internet et réessayez.",
  },
  miniappInstall: {
    fromLocalNetwork: "Depuis votre réseau local\n{{address}}",
    install: "Installer",
    from: "Depuis {{host}}",
    nameWithRating: "{{name}} · {{rating}}",
    replaces: "Elle remplace la {{name}} que vous avez actuellement.",
    opening: "Ouverture de la miniapp…",
    installed: "{{name}} est sur votre écran d'accueil",
    installing: "Installation de {{name}}…",
    failedTitle: "Impossible d'installer cette miniapp",
    notALink: "Ce n'est pas un lien vers une miniapp.",
    notAMiniapp: "{{host}} ne propose pas de miniapp.",
    domainMismatch: "Le nom de cette miniapp ne correspond pas à son site web.",
    unavailable: "Cette miniapp n'est pas disponible.",
    needsNewerApp: "{{name}} nécessite une version plus récente de la Mentra App.",
    needsNewerAppUnnamed: "Cette miniapp nécessite une version plus récente de la Mentra App.",
    needsGlasses: "Nécessite des lunettes avec {{features}}.",
    featuresAnd: "{{first}} et {{last}}",
    featureCamera: "une caméra",
    featureDisplay: "un écran",
    featureMicrophone: "un microphone",
    featureSpeaker: "un haut-parleur",
    featureMotion: "un capteur de mouvement",
    featureButton: "un bouton",
    featureLight: "un voyant",
    featureWifi: "le Wi-Fi",
    accessDenied: "{{host}} n'a pas autorisé votre compte Mentra à installer cette miniapp.",
    network: "Impossible de joindre {{host}}. Vérifiez votre connexion et réessayez.",
    integrity: "Les fichiers de cette miniapp ne correspondent pas à ce que décrit son site web. Réessayez plus tard.",
    signatureInvalid: "La signature de cette miniapp n'a pas pu être vérifiée, elle n'a donc pas été installée.",
    directoryUnavailable: "Impossible de joindre la Mentra Miniapp Store. Vérifiez votre connexion et réessayez.",
    failed: "Un problème est survenu. Réessayez.",
    addTitle: "Ajouter une miniapp",
    addBody: "Installez une miniapp depuis son code QR ou son lien. Vous verrez d'où elle vient avant de l'installer.",
    scanLabel: "Scanner un code QR",
    scanSubtitle: "Le code QR d'une miniapp ou son code de la Mentra Miniapp Store",
    scanTitle: "Scannez le code QR d'une miniapp",
    scanHint: "Pointez l'appareil photo vers le code QR de la miniapp",
    pasteLabel: "Coller une URL",
    pastePlaceholder: "https://notes.example.com/",
    pasteSubtitle: "L'URL d'une miniapp, ou son lien de la Mentra Miniapp Store",
    continue: "Continuer",
    homeLink: "Ajouter une miniapp",
  },
  login: {
    ...en.login,
    linkSignInTitle: "Se connecter avec ce lien ?",
    linkSignInMessage: "Ce lien vous connecte en tant que {{email}}. Continuez uniquement s'il s'agit de votre compte.",
    linkSignInSwitchMessage:
      "Vous êtes connecté en tant que {{current}}. Ce lien vous connecte plutôt en tant que {{email}}. Continuez uniquement s'il s'agit de votre compte.",
    linkSignInSwitchUnknownMessage:
      "Vous êtes connecté à un autre compte. Ce lien vous connecte plutôt en tant que {{email}}. Continuez uniquement s'il s'agit de votre compte.",
    linkSignInContinue: "Se connecter",
  },
} satisfies TranslationResource

export default fr
