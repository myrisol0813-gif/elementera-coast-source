// Autonomous activity borrows ordinary model permissions, never a fictional
// chat turn or the official MCP role. These are explicit, opt-in tool groups.
// Tools requiring a live user turn, media target or destructive action stay out.
export const DREAM_TOOL_GROUPS=Object.freeze({
  allowHistoryImageRead:['dream_read_history_image'],
  allowHistoryFileRead:['dream_read_history_file'],
  allowWeb:['independent_web_search','independent_web_read'],
  allowLibrary:['library_books','library_read','library_notes'],
  allowMemory:['memory_search'],
  allowSelfPortraitProposal:['global_excerpt_propose'],
  allowUserPortraitProposal:['user_portrait_propose'],
  allowDailyRead:['list_daily_moments','list_daily_diaries'],
  allowWorldbookRead:['worldbook_list'],
  allowCrossWindow:['cross_window_search','cross_window_read_recent','cross_window_keyword_search','cross_window_read_messages'],
  allowDreamReadback:['dream_readback'],
  allowCalendar:['calendar_list'],
  allowCollection:['vault_search_index','vault_read_selected'],
  allowLibraryWrite:['library_write'],
  allowLibraryEdit:['library_write'],
  allowDailyWrite:['create_moment','create_diary'],
  allowDailyInteract:['moment_comment','moment_like'],
  allowCalendarWrite:['calendar_create'],
  allowCalendarEdit:['calendar_update','calendar_delete'],
  allowVoice:['voice_create'],
  allowImage:['image_generate'],
  allowMemoryCandidate:['dream_memory_candidate'],
  allowMessage:['dream_send_message'],
  allowStickerSend:['dream_sticker_search'],
});
export const DREAM_CONTEXT_FLAGS=Object.freeze(['includeRecentChat','includeHistoryAttachments','includeSoil','includeRecall','includeWorldbook','includeDogtalk','includeCustom','includeUserPortrait','includeSelfPortrait','includeConversationCount','includeWeather','includeCalendar','includeSteps','includeAppUsage','allowImageReadback']);
export const DREAM_TOOL_FLAGS=Object.freeze(Object.keys(DREAM_TOOL_GROUPS));
export function dreamToolAllowed(config,name){
  const e=config?.execution||{};
  if(name==='dream_read_history_image')return e.allowHistoryImageRead===true&&e.readHistory===true&&e.includeHistoryAttachments===true;
  if(name==='dream_read_history_file')return e.allowHistoryFileRead===true&&e.readHistory===true&&e.includeHistoryAttachments===true;
  if(name==='dream_read_history')return e.readHistory===true;
  if(name==='dream_write_note')return e.writeNote===true;
  if(name==='dream_schedule_extra')return config.allowExtra===true&&e.extraPerDay>0;
  if(name==='voice_create'&&(e.voiceLimit??1)===0||name==='image_generate'&&(e.imageLimit??1)===0)return false;
  return Object.entries(DREAM_TOOL_GROUPS).some(([flag,names])=>e[flag]===true&&names.includes(name));
}
export function dreamToolNames(config){
  return [...new Set(Object.values(DREAM_TOOL_GROUPS).flat())].filter(name=>dreamToolAllowed(config,name));
}
