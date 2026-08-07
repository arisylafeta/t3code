import type { ApprovalRequestId, ProviderUserInputAnswers } from "@t3tools/contracts";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { cn } from "../../lib/cn";
import type {
  PendingUserInputDraftAnswer,
  PendingUserInputRequest,
} from "../../lib/threadActivity";
import { buildPendingUserInputCardModel } from "./pendingUserInputCardModel";

export interface PendingUserInputCardProps {
  readonly pendingUserInput: PendingUserInputRequest;
  readonly drafts: Record<string, PendingUserInputDraftAnswer>;
  readonly answers: ProviderUserInputAnswers | null;
  readonly respondingUserInputId: ApprovalRequestId | null;
  readonly onSelectOption: (
    requestId: ApprovalRequestId,
    questionId: string,
    label: string,
  ) => void;
  readonly onChangeCustomAnswer: (
    requestId: ApprovalRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmit: (answersOverride?: ProviderUserInputAnswers) => Promise<unknown>;
}

export function PendingUserInputCard(props: PendingUserInputCardProps) {
  const dialogModel =
    "kind" in props.pendingUserInput
      ? buildPendingUserInputCardModel(props.pendingUserInput, props.drafts)
      : null;
  const questionRequest = "kind" in props.pendingUserInput ? null : props.pendingUserInput;
  const isResponding = props.respondingUserInputId === props.pendingUserInput.requestId;

  // The surface is opaque on purpose: the card floats over the thread feed
  // with no blur behind it, so a translucent background renders the questions
  // on top of whatever message happens to sit underneath.
  return (
    <View className="gap-2.5 rounded-[20px] border border-neutral-200 bg-neutral-100 p-4 dark:border-white/6 dark:bg-neutral-900">
      <Text className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-sky-700 dark:text-sky-300">
        User input needed
      </Text>
      <Text className="font-t3-bold text-lg text-neutral-950 dark:text-neutral-50">
        {dialogModel?.title ?? "Fill in the pending answers"}
      </Text>
      {dialogModel ? (
        <View className="gap-2.5 pt-1">
          {dialogModel.message ? (
            <Text className="font-sans text-base leading-snug text-neutral-950 dark:text-neutral-50">
              {dialogModel.message}
            </Text>
          ) : null}
          {dialogModel.options.length > 0 ? (
            <View className="flex-row flex-wrap gap-2.5">
              {dialogModel.options.map((option) => (
                <Pressable
                  key={option.draftValue}
                  className={cn(
                    "rounded-full border px-3 py-2.5",
                    option.selected
                      ? "border-blue-300/50 bg-blue-50 dark:border-blue-400/28 dark:bg-blue-400/14"
                      : "border-neutral-200 bg-white dark:border-white/6 dark:bg-neutral-950/70",
                  )}
                  onPress={() =>
                    props.onSelectOption(
                      props.pendingUserInput.requestId,
                      option.fieldId,
                      option.draftValue,
                    )
                  }
                >
                  <Text
                    className={cn(
                      "font-t3-bold text-sm",
                      option.selected
                        ? "text-sky-700 dark:text-sky-300"
                        : "text-neutral-600 dark:text-neutral-300",
                    )}
                  >
                    {option.label}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          {dialogModel.textInput ? (
            <TextInput
              value={dialogModel.textInput.value}
              onChangeText={(value) =>
                props.onChangeCustomAnswer(
                  props.pendingUserInput.requestId,
                  dialogModel.textInput!.fieldId,
                  value,
                )
              }
              placeholder={dialogModel.textInput.placeholder}
              multiline={dialogModel.textInput.multiline}
              textAlignVertical={dialogModel.textInput.multiline ? "top" : "center"}
              className={cn(
                "rounded-2xl border border-neutral-200 bg-white px-3.5 py-3 font-sans text-base text-neutral-950 dark:border-white/8 dark:bg-neutral-950/70 dark:text-neutral-50",
                dialogModel.textInput.multiline ? "min-h-[120px] max-h-[240px]" : "min-h-[54px]",
              )}
            />
          ) : null}
        </View>
      ) : questionRequest ? (
        questionRequest.questions.map((question) => {
          const draft = props.drafts[question.id];
          return (
            <View key={question.id} className="gap-2 pt-1">
              <Text className="font-t3-bold text-xs uppercase tracking-[1px] text-neutral-500 dark:text-neutral-500">
                {question.header}
              </Text>
              <Text className="font-sans text-base leading-snug text-neutral-950 dark:text-neutral-50">
                {question.question}
              </Text>
              <View className="flex-row flex-wrap gap-2.5">
                {question.options.map((option) => {
                  const selected =
                    draft?.selectedOptionLabel === option.label &&
                    !draft.customAnswer?.trim().length;
                  return (
                    <Pressable
                      key={option.label}
                      className={cn(
                        "rounded-full border px-3 py-2.5 ",
                        selected
                          ? "border-blue-300/50 bg-blue-50 dark:border-blue-400/28 dark:bg-blue-400/14"
                          : "border-neutral-200 bg-white dark:border-white/6 dark:bg-neutral-950/70",
                      )}
                      onPress={() =>
                        props.onSelectOption(
                          props.pendingUserInput.requestId,
                          question.id,
                          option.label,
                        )
                      }
                    >
                      <Text
                        className={cn(
                          "font-t3-bold text-sm",
                          selected
                            ? "text-sky-700 dark:text-sky-300"
                            : "text-neutral-600 dark:text-neutral-300",
                        )}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <TextInput
                value={draft?.customAnswer ?? ""}
                onChangeText={(value) =>
                  props.onChangeCustomAnswer(props.pendingUserInput.requestId, question.id, value)
                }
                placeholder="Or type a custom answer"
                className="min-h-[54px] rounded-2xl border border-neutral-200 bg-white px-3.5 py-3 font-sans text-base text-neutral-950 dark:border-white/8 dark:bg-neutral-950/70 dark:text-neutral-50"
              />
            </View>
          );
        })
      ) : null}
      {dialogModel ? (
        <View className="gap-2">
          <Pressable
            className={cn(
              "items-center justify-center rounded-2xl px-4 py-3.5",
              props.answers ? "bg-blue-500" : "bg-neutral-200 dark:bg-neutral-700/60",
            )}
            disabled={props.answers === null || isResponding}
            onPress={() => void props.onSubmit()}
          >
            <Text className="font-t3-extrabold text-sm text-white">{dialogModel.submitLabel}</Text>
          </Pressable>
          <Pressable
            className="items-center justify-center rounded-2xl border border-neutral-200 bg-white px-4 py-3.5 dark:border-white/8 dark:bg-neutral-950/70"
            disabled={isResponding}
            onPress={() => void props.onSubmit(dialogModel.cancelAnswers)}
          >
            <Text className="font-t3-bold text-sm text-neutral-600 dark:text-neutral-300">
              Cancel
            </Text>
          </Pressable>
        </View>
      ) : (
        <Pressable
          className={cn(
            "items-center justify-center rounded-2xl px-4 py-3.5",
            props.answers ? "bg-blue-500" : "bg-neutral-200 dark:bg-neutral-700/60",
          )}
          disabled={props.answers === null || isResponding}
          onPress={() => void props.onSubmit()}
        >
          <Text className="font-t3-extrabold text-sm text-white">Submit answers</Text>
        </Pressable>
      )}
    </View>
  );
}
