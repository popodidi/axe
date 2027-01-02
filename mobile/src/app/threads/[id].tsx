import { useLocalSearchParams } from "expo-router";
import { back } from "../../back";
import { ThreadList } from "../../thread-list";
import { openChat } from "../../threads";

export default function ThreadsScreen() {
  const id = Number(useLocalSearchParams<{ id: string }>().id);
  return <ThreadList id={id} onBack={back} onPick={(thread) => openChat(thread, id)} />;
}
