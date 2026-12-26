"use client";

import { useRouter } from "next/navigation";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger } from "@/components/ui/select";
import { formatDayTime } from "@/lib/format/datetime";
import type { SessionListGroup } from "@/lib/sessionCheckIn";

/*
 * Session check-in on the desk (docs/SESSION_CHECK_IN.md): pick one
 * session's list, grouped by room and in time order, or set this device to a
 * room ("room mode"). Each choice is its own address (`?list=` or `?room=`),
 * like the list tabs.
 */
export function SessionDeskPicker({ deskPath, groups, rooms, selectedListId, selectedRoomId, timeZone }: {
  deskPath: string;
  groups: SessionListGroup[];
  rooms: Array<{ id: string; name: string }>;
  selectedListId: string | null;
  selectedRoomId: string | null;
  timeZone: string;
}) {
  const router = useRouter();
  const selectedSession = selectedListId ? groups.flatMap((group) => group.options).find((option) => option.listId === selectedListId) ?? null : null;
  const selectedRoom = selectedRoomId ? rooms.find((room) => room.id === selectedRoomId) ?? null : null;
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center" data-testid="session-desk-picker">
      <div className="min-w-0 sm:w-80">
        <Select value={selectedSession?.listId ?? ""} onValueChange={(listId) => router.push(`${deskPath}?list=${encodeURIComponent(listId)}`)}>
          <SelectTrigger aria-label="Session" data-placeholder={selectedSession ? undefined : ""}>
            {selectedSession ? `${selectedSession.title} · ${selectedSession.trackName}` : "Choose a session"}
          </SelectTrigger>
          <SelectContent>
            {groups.map((group) => (
              <SelectGroup key={group.trackId}>
                <SelectLabel>{group.trackName}</SelectLabel>
                {group.options.map((option) => (
                  <SelectItem key={option.listId} value={option.listId} description={formatDayTime(option.start, timeZone)}>
                    {option.title}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
      </div>
      {rooms.length > 0 ? (
        <div className="min-w-0 sm:w-64">
          <Select value={selectedRoom?.id ?? ""} onValueChange={(roomId) => router.push(`${deskPath}?room=${encodeURIComponent(roomId)}`)}>
            <SelectTrigger aria-label="Room mode" data-placeholder={selectedRoom ? undefined : ""}>
              {selectedRoom ? `Room mode: ${selectedRoom.name}` : "Room mode"}
            </SelectTrigger>
            <SelectContent>
              {rooms.map((room) => (
                <SelectItem key={room.id} value={room.id} description="Scans go to the session running here">
                  {room.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
    </div>
  );
}
