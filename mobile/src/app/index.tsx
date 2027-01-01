import { View } from "react-native";
import { useSession } from "../hooks";
import { Connect } from "../connect";
import ChatScreen from "./chat/[id]";

/** One home screen: the chats, or the server's address and key while there is none. */
export default function Index() {
  const { ready, server } = useSession();
  if (!ready) return <View />;
  return server ? <ChatScreen home /> : <Connect />;
}
