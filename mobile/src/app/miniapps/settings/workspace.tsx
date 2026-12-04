import {useFocusEffect} from "expo-router/react-navigation"
import {useCallback, useEffect, useState} from "react"
import {ScrollView, View} from "react-native"

import {Button, Header, Screen, Text} from "@/components/ignite"
import {useAppTheme} from "@/contexts/ThemeContext"
import {leaveWithConfirm, ManagementLine, roleLabel, SeeLists, WorkspaceTile} from "@/effects/FleetSheets"
import {translate} from "@/i18n/translate"
import {useIsManagedByFleet} from "@/services/fleet/fleetManagement"
import {refreshMyWorkspace, useMyWorkspaceStore} from "@/services/fleet/myWorkspace"
import {useNavigationStore} from "@/stores/navigation"

/**
 * The workspace the person is in: its name and their role, who manages them (only while Fleet manages them), what
 * the workspace can and can't see, and Leave. In place of Leave, the only Owner reads why they cannot leave from the
 * phone, and a member whose workspace's Owners don't let members leave (`mayLeave: false`) reads that. Hidden when
 * they are in no workspace. The workspace is read again each time the page gains focus.
 */
export default function WorkspaceScreen() {
  const {goBack} = useNavigationStore.getState()
  const {theme} = useAppTheme()
  const workspace = useMyWorkspaceStore((state) => state.workspace)
  const loaded = useMyWorkspaceStore((state) => state.loaded)
  const managed = useIsManagedByFleet()
  const [lastOwner, setLastOwner] = useState(false)
  const [leaveRefused, setLeaveRefused] = useState(false)
  const [leaving, setLeaving] = useState(false)

  useFocusEffect(
    useCallback(() => {
      setLeaveRefused(false)
      void refreshMyWorkspace()
    }, []),
  )

  // No workspace (never joined, left, or removed): there is nothing to show here.
  useEffect(() => {
    if (loaded && !workspace) goBack()
  }, [loaded, workspace, goBack])

  if (!workspace) return null

  // What Core last said, or a refusal heard since: that one stands until the page reads the workspace again.
  const notAllowed = workspace.mayLeave === false || leaveRefused

  const leave = async () => {
    if (leaving) return
    setLeaving(true)
    try {
      const outcome = await leaveWithConfirm(workspace)
      if (outcome === "last_owner") setLastOwner(true)
      // The Owners turned leaving off since the page read the workspace.
      if (outcome === "not_allowed") setLeaveRefused(true)
    } finally {
      setLeaving(false)
    }
  }

  return (
    <Screen preset="fixed">
      <Header title={translate("fleet:pageTitle")} leftIcon="chevron-left" onLeftPress={() => goBack()} />
      <ScrollView className="-mx-6 px-6 pt-4" contentContainerClassName="gap-6 pb-16">
        <View className="flex-row items-center gap-4" testID="workspace.header">
          <WorkspaceTile name={workspace.name} />
          <View className="flex-1">
            <Text text={workspace.name} weight="semibold" className="text-xl text-secondary-foreground" />
            <Text text={roleLabel(workspace.role)} className="text-sm text-muted-foreground" testID="workspace.role" />
          </View>
        </View>
        {managed && <ManagementLine />}
        <SeeLists />
        {lastOwner ? (
          <Text
            text={translate("fleet:lastOwner")}
            className="text-center text-[15px] leading-[21px] text-muted-foreground"
            testID="workspace.lastOwner"
          />
        ) : notAllowed ? (
          <Text
            text={translate("fleet:leaveNotAllowed")}
            className="text-center text-[15px] leading-[21px] text-muted-foreground"
            testID="workspace.leaveNotAllowed"
          />
        ) : (
          <Button
            text={translate("fleet:leaveWorkspace")}
            preset="alternate"
            className="min-h-[50px]"
            textStyle={{fontSize: 16, color: theme.colors.error}}
            disabled={leaving}
            onPress={leave}
            testID="workspace.leave"
          />
        )}
      </ScrollView>
    </Screen>
  )
}
