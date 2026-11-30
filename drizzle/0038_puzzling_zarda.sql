ALTER TABLE "memory_v2_changes" RENAME TO "memory_changes";--> statement-breakpoint
ALTER TABLE "memory_v2_daily" RENAME TO "memory_daily";--> statement-breakpoint
ALTER TABLE "memory_v2_entries" RENAME TO "memory_entries";--> statement-breakpoint
ALTER TABLE "memory_v2_entry_people" RENAME TO "memory_entry_people";--> statement-breakpoint
ALTER TABLE "memory_v2_forget_topics" RENAME TO "memory_forget_topics";--> statement-breakpoint
ALTER TABLE "memory_v2_links" RENAME TO "memory_links";--> statement-breakpoint
ALTER TABLE "memory_v2_pages" RENAME TO "memory_pages";--> statement-breakpoint
ALTER TABLE "testers" RENAME COLUMN "memory_v2_through" TO "memory_through";--> statement-breakpoint
ALTER TABLE "memory_changes" RENAME CONSTRAINT "memory_v2_changes_tester_id_testers_id_fk" TO "memory_changes_tester_id_testers_id_fk";--> statement-breakpoint
ALTER TABLE "memory_changes" RENAME CONSTRAINT "memory_v2_changes_entry_id_memory_v2_entries_id_fk" TO "memory_changes_entry_id_memory_entries_id_fk";--> statement-breakpoint
ALTER TABLE "memory_changes" RENAME CONSTRAINT "memory_v2_changes_page_id_memory_v2_pages_id_fk" TO "memory_changes_page_id_memory_pages_id_fk";--> statement-breakpoint
ALTER TABLE "memory_daily" RENAME CONSTRAINT "memory_v2_daily_tester_id_testers_id_fk" TO "memory_daily_tester_id_testers_id_fk";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_page_id_memory_v2_pages_id_fk" TO "memory_entries_page_id_memory_pages_id_fk";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_tester_id_testers_id_fk" TO "memory_entries_tester_id_testers_id_fk";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_source_message_id_messages_id_fk" TO "memory_entries_source_message_id_messages_id_fk";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_source_call_id_onboarding_calls_id_fk" TO "memory_entries_source_call_id_onboarding_calls_id_fk";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_replaces_id_memory_v2_entries_id_fk" TO "memory_entries_replaces_id_memory_entries_id_fk";--> statement-breakpoint
ALTER TABLE "memory_entry_people" RENAME CONSTRAINT "memory_v2_entry_people_entry_id_memory_v2_entries_id_fk" TO "memory_entry_people_entry_id_memory_entries_id_fk";--> statement-breakpoint
ALTER TABLE "memory_entry_people" RENAME CONSTRAINT "memory_v2_entry_people_page_id_memory_v2_pages_id_fk" TO "memory_entry_people_page_id_memory_pages_id_fk";--> statement-breakpoint
ALTER TABLE "memory_forget_topics" RENAME CONSTRAINT "memory_v2_forget_topics_tester_id_testers_id_fk" TO "memory_forget_topics_tester_id_testers_id_fk";--> statement-breakpoint
ALTER TABLE "memory_links" RENAME CONSTRAINT "memory_v2_links_from_page_id_memory_v2_pages_id_fk" TO "memory_links_from_page_id_memory_pages_id_fk";--> statement-breakpoint
ALTER TABLE "memory_links" RENAME CONSTRAINT "memory_v2_links_to_page_id_memory_v2_pages_id_fk" TO "memory_links_to_page_id_memory_pages_id_fk";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_tester_id_testers_id_fk" TO "memory_pages_tester_id_testers_id_fk";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_parent_id_memory_v2_pages_id_fk" TO "memory_pages_parent_id_memory_pages_id_fk";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_goal_slug_goals_slug_fk" TO "memory_pages_goal_slug_goals_slug_fk";--> statement-breakpoint
ALTER TABLE "memory_daily" RENAME CONSTRAINT "memory_v2_daily_tester_date_unique" TO "memory_daily_tester_date_unique";--> statement-breakpoint
ALTER TABLE "memory_entry_people" RENAME CONSTRAINT "memory_v2_entry_people_unique" TO "memory_entry_people_unique";--> statement-breakpoint
ALTER TABLE "memory_links" RENAME CONSTRAINT "memory_v2_links_unique" TO "memory_links_unique";--> statement-breakpoint
ALTER TABLE "memory_changes" RENAME CONSTRAINT "memory_v2_changes_kind_check" TO "memory_changes_kind_check";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_type_check" TO "memory_entries_type_check";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_status_check" TO "memory_entries_status_check";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_type_status_check" TO "memory_entries_type_status_check";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_when_check" TO "memory_entries_when_check";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_origin_check" TO "memory_entries_origin_check";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_source_check" TO "memory_entries_source_check";--> statement-breakpoint
ALTER TABLE "memory_links" RENAME CONSTRAINT "memory_v2_links_kind_check" TO "memory_links_kind_check";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_kind_check" TO "memory_pages_kind_check";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_status_check" TO "memory_pages_status_check";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_tier_check" TO "memory_pages_tier_check";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_parent_check" TO "memory_pages_parent_check";--> statement-breakpoint
ALTER INDEX "memory_v2_changes_tester_night_idx" RENAME TO "memory_changes_tester_night_idx";--> statement-breakpoint
ALTER INDEX "memory_v2_daily_tester_idx" RENAME TO "memory_daily_tester_idx";--> statement-breakpoint
ALTER INDEX "memory_v2_entries_page_idx" RENAME TO "memory_entries_page_idx";--> statement-breakpoint
ALTER INDEX "memory_v2_entries_tester_idx" RENAME TO "memory_entries_tester_idx";--> statement-breakpoint
ALTER INDEX "memory_v2_entry_people_entry_idx" RENAME TO "memory_entry_people_entry_idx";--> statement-breakpoint
ALTER INDEX "memory_v2_forget_topics_tester_idx" RENAME TO "memory_forget_topics_tester_idx";--> statement-breakpoint
ALTER INDEX "memory_v2_pages_tester_idx" RENAME TO "memory_pages_tester_idx";--> statement-breakpoint
ALTER INDEX "memory_v2_pages_one_root_idx" RENAME TO "memory_pages_one_root_idx";--> statement-breakpoint
ALTER INDEX "memory_v2_pages_one_coaching_idx" RENAME TO "memory_pages_one_coaching_idx";--> statement-breakpoint
ALTER INDEX "memory_v2_pages_one_people_idx" RENAME TO "memory_pages_one_people_idx";--> statement-breakpoint
ALTER INDEX "memory_v2_pages_one_places_idx" RENAME TO "memory_pages_one_places_idx";--> statement-breakpoint
ALTER INDEX "memory_v2_pages_one_goal_idx" RENAME TO "memory_pages_one_goal_idx";--> statement-breakpoint
ALTER INDEX "memory_v2_changes_pkey" RENAME TO "memory_changes_pkey";--> statement-breakpoint
ALTER INDEX "memory_v2_daily_pkey" RENAME TO "memory_daily_pkey";--> statement-breakpoint
ALTER INDEX "memory_v2_entries_pkey" RENAME TO "memory_entries_pkey";--> statement-breakpoint
ALTER INDEX "memory_v2_entry_people_pkey" RENAME TO "memory_entry_people_pkey";--> statement-breakpoint
ALTER INDEX "memory_v2_forget_topics_pkey" RENAME TO "memory_forget_topics_pkey";--> statement-breakpoint
ALTER INDEX "memory_v2_links_pkey" RENAME TO "memory_links_pkey";--> statement-breakpoint
ALTER INDEX "memory_v2_pages_pkey" RENAME TO "memory_pages_pkey";--> statement-breakpoint
ALTER TABLE "memory_changes" RENAME CONSTRAINT "memory_v2_changes_created_at_not_null" TO "memory_changes_created_at_not_null";--> statement-breakpoint
ALTER TABLE "memory_changes" RENAME CONSTRAINT "memory_v2_changes_id_not_null" TO "memory_changes_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_changes" RENAME CONSTRAINT "memory_v2_changes_kind_not_null" TO "memory_changes_kind_not_null";--> statement-breakpoint
ALTER TABLE "memory_changes" RENAME CONSTRAINT "memory_v2_changes_night_not_null" TO "memory_changes_night_not_null";--> statement-breakpoint
ALTER TABLE "memory_changes" RENAME CONSTRAINT "memory_v2_changes_summary_not_null" TO "memory_changes_summary_not_null";--> statement-breakpoint
ALTER TABLE "memory_changes" RENAME CONSTRAINT "memory_v2_changes_tester_id_not_null" TO "memory_changes_tester_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_daily" RENAME CONSTRAINT "memory_v2_daily_created_at_not_null" TO "memory_daily_created_at_not_null";--> statement-breakpoint
ALTER TABLE "memory_daily" RENAME CONSTRAINT "memory_v2_daily_date_not_null" TO "memory_daily_date_not_null";--> statement-breakpoint
ALTER TABLE "memory_daily" RENAME CONSTRAINT "memory_v2_daily_id_not_null" TO "memory_daily_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_daily" RENAME CONSTRAINT "memory_v2_daily_source_message_ids_not_null" TO "memory_daily_source_message_ids_not_null";--> statement-breakpoint
ALTER TABLE "memory_daily" RENAME CONSTRAINT "memory_v2_daily_summary_not_null" TO "memory_daily_summary_not_null";--> statement-breakpoint
ALTER TABLE "memory_daily" RENAME CONSTRAINT "memory_v2_daily_tester_id_not_null" TO "memory_daily_tester_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_daily" RENAME CONSTRAINT "memory_v2_daily_updated_at_not_null" TO "memory_daily_updated_at_not_null";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_created_at_not_null" TO "memory_entries_created_at_not_null";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_id_not_null" TO "memory_entries_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_origin_not_null" TO "memory_entries_origin_not_null";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_page_id_not_null" TO "memory_entries_page_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_status_not_null" TO "memory_entries_status_not_null";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_tester_id_not_null" TO "memory_entries_tester_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_text_not_null" TO "memory_entries_text_not_null";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_type_not_null" TO "memory_entries_type_not_null";--> statement-breakpoint
ALTER TABLE "memory_entries" RENAME CONSTRAINT "memory_v2_entries_updated_at_not_null" TO "memory_entries_updated_at_not_null";--> statement-breakpoint
ALTER TABLE "memory_entry_people" RENAME CONSTRAINT "memory_v2_entry_people_entry_id_not_null" TO "memory_entry_people_entry_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_entry_people" RENAME CONSTRAINT "memory_v2_entry_people_id_not_null" TO "memory_entry_people_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_entry_people" RENAME CONSTRAINT "memory_v2_entry_people_page_id_not_null" TO "memory_entry_people_page_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_forget_topics" RENAME CONSTRAINT "memory_v2_forget_topics_at_not_null" TO "memory_forget_topics_at_not_null";--> statement-breakpoint
ALTER TABLE "memory_forget_topics" RENAME CONSTRAINT "memory_v2_forget_topics_id_not_null" TO "memory_forget_topics_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_forget_topics" RENAME CONSTRAINT "memory_v2_forget_topics_tester_id_not_null" TO "memory_forget_topics_tester_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_forget_topics" RENAME CONSTRAINT "memory_v2_forget_topics_topic_not_null" TO "memory_forget_topics_topic_not_null";--> statement-breakpoint
ALTER TABLE "memory_links" RENAME CONSTRAINT "memory_v2_links_created_at_not_null" TO "memory_links_created_at_not_null";--> statement-breakpoint
ALTER TABLE "memory_links" RENAME CONSTRAINT "memory_v2_links_from_page_id_not_null" TO "memory_links_from_page_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_links" RENAME CONSTRAINT "memory_v2_links_id_not_null" TO "memory_links_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_links" RENAME CONSTRAINT "memory_v2_links_kind_not_null" TO "memory_links_kind_not_null";--> statement-breakpoint
ALTER TABLE "memory_links" RENAME CONSTRAINT "memory_v2_links_to_page_id_not_null" TO "memory_links_to_page_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_about_not_null" TO "memory_pages_about_not_null";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_created_at_not_null" TO "memory_pages_created_at_not_null";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_id_not_null" TO "memory_pages_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_kind_not_null" TO "memory_pages_kind_not_null";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_other_names_not_null" TO "memory_pages_other_names_not_null";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_status_not_null" TO "memory_pages_status_not_null";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_tester_id_not_null" TO "memory_pages_tester_id_not_null";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_tier_not_null" TO "memory_pages_tier_not_null";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_title_not_null" TO "memory_pages_title_not_null";--> statement-breakpoint
ALTER TABLE "memory_pages" RENAME CONSTRAINT "memory_v2_pages_updated_at_not_null" TO "memory_pages_updated_at_not_null";