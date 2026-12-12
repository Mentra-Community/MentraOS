import {DeviceTypes, engine} from "@mentra/engine"
import {useState} from "react"
import {View, ViewStyle} from "react-native"

import {Button, Text} from "@/components/ignite"
import GlassView from "@/components/ui/GlassView"
import {useAppTheme} from "@/contexts/ThemeContext"
import {isGlassesModelAllowedByDeployment} from "@/services/deployment/glassesPolicy"
import {useNavigationStore} from "@/stores/navigation"

export const PairGlassesCard = ({style}: {style?: ViewStyle}) => {
  const {theme} = useAppTheme()
  const {push} = useNavigationStore.getState()
  const [started, setStarted] = useState(false)
  const simulatedGlassesAllowed = isGlassesModelAllowedByDeployment(DeviceTypes.SIMULATED)

  if (!started) {
    return (
      <GlassView className="p-5 bg-primary-foreground" style={style}>
        <Text tx="onboarding:doYouHaveGlasses" className="text-lg font-semibold text-secondary-foreground mb-4" />
        <View className="flex-col gap-4 w-full">
          <Button
            flex={false}
            tx="home:pairGlasses"
            preset="primary"
            onPress={() => push("/pairing/select-glasses-model")}
          />
          {simulatedGlassesAllowed && (
            <Button
              flex={false}
              tx="home:setupWithoutGlasses"
              preset="secondary"
              style={{backgroundColor: theme.colors.background}}
              onPress={() => setStarted(true)}
            />
          )}
        </View>
      </GlassView>
    )
  }

  return (
    <GlassView className="p-5 bg-primary-foreground" style={style}>
      <Text tx="onboarding:phoneMode" className="text-lg font-semibold text-secondary-foreground mb-2" />
      <Text tx="onboarding:phoneModeDescription" className="text-xs font-semibold text-muted-foreground mb-9" />
      {/* Half the row each while "Connect glasses" fits in its half. On a narrow phone or in a longer language it
          takes the width its label needs and Start the rest: a label squeezed into a half that is a hair too narrow
          is measured as two lines and drawn as one, off-centre. */}
      <View className="flex-row">
        <View className="grow pr-2">
          <Button
            flex
            tx="home:start"
            preset="primary"
            onPress={() => {
              engine.glasses.connectSimulated()
            }}
          />
        </View>
        <View className="shrink min-w-1/2 pl-2">
          <Button
            flex
            tx="home:connectGlasses"
            preset="secondary"
            style={{backgroundColor: theme.colors.background}}
            onPress={() => push("/pairing/select-glasses-model")}
          />
        </View>
      </View>
    </GlassView>
  )
}
