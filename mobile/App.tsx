import React from "react";
import { NavigationContainer } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { StatusBar } from "expo-status-bar";

import DashboardScreen from "./screens/DashboardScreen";
import NodeDetailScreen from "./screens/NodeDetailScreen";
import IncidentsScreen from "./screens/IncidentsScreen";
import IncidentDetailScreen from "./screens/IncidentDetailScreen";
import SettingsScreen from "./screens/SettingsScreen";
import type { Incident } from "./lib/api";

export type RootStackParamList = {
  Dashboard: undefined;
  NodeDetail: { nodeId: string };
  Incidents: undefined;
  IncidentDetail: { incident: Incident };
  Settings: undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();

export default function App() {
  return (
    <NavigationContainer>
      <StatusBar style="auto" />
      <Stack.Navigator initialRouteName="Dashboard">
        <Stack.Screen
          name="Dashboard"
          component={DashboardScreen}
          options={{ title: "XDCNet Nodes" }}
        />
        <Stack.Screen
          name="NodeDetail"
          component={NodeDetailScreen}
          options={{ title: "Node Details" }}
        />
        <Stack.Screen
          name="Incidents"
          component={IncidentsScreen}
          options={{ title: "Incidents" }}
        />
        <Stack.Screen
          name="IncidentDetail"
          component={IncidentDetailScreen}
          options={{ title: "Incident Command" }}
        />
        <Stack.Screen
          name="Settings"
          component={SettingsScreen}
          options={{ title: "Settings" }}
        />
      </Stack.Navigator>
    </NavigationContainer>
  );
}
