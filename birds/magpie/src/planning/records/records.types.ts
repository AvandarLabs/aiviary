import type { z } from "zod";
import type {
  CRITERION_ID_SCHEMA,
  CRITERION_SCHEMA,
  DRAFT_SCHEMA,
  EXPLORATION_SCHEMA,
  FINDING_SCHEMA,
  MANUAL_VERIFICATION_SCHEMA,
  OPTION_ID_SCHEMA,
  PLANNING_DEPTH_SCHEMA,
  PLAN_TASK_SCHEMA,
  QUESTION_ID_SCHEMA,
  QUESTION_OPTION_SCHEMA,
  QUESTION_SCHEMA,
  TASK_ID_SCHEMA,
  VERIFICATION_LINK_SCHEMA,
} from "./recordsSchemaHelpers.ts";

/** Planning depth (`standard` or `full`). */
export type PlanningDepth = z.infer<typeof PLANNING_DEPTH_SCHEMA>;

/** Question option identifier (`A`, `B`, or `C`). */
export type OptionId = z.infer<typeof OPTION_ID_SCHEMA>;

/** Question identifier (`Q1` through `Q3`). */
export type QuestionId = z.infer<typeof QUESTION_ID_SCHEMA>;

/** Acceptance criterion identifier (`C1` through `C32`). */
export type CriterionId = z.infer<typeof CRITERION_ID_SCHEMA>;

/** Plan task identifier (`T1` through `T32`). */
export type TaskId = z.infer<typeof TASK_ID_SCHEMA>;

/** One cited workspace finding in an exploration response. */
export type Finding = z.infer<typeof FINDING_SCHEMA>;

/** One labeled option with consequences in a planning question. */
export type QuestionOption = z.infer<typeof QUESTION_OPTION_SCHEMA>;

/** One bounded planning question with recommendation and change condition. */
export type Question = z.infer<typeof QUESTION_SCHEMA>;

/** Validated version-1 exploration model response. */
export type Exploration = z.infer<typeof EXPLORATION_SCHEMA>;

/** One observable acceptance criterion in the spec. */
export type Criterion = z.infer<typeof CRITERION_SCHEMA>;

/** One manual verification procedure and expected observation. */
export type ManualVerification = z.infer<typeof MANUAL_VERIFICATION_SCHEMA>;

/** One verification link pairing a criterion with a check ID or manual test. */
export type VerificationLink = z.infer<typeof VERIFICATION_LINK_SCHEMA>;

/** One ordered implementation task in a draft plan. */
export type PlanTask = z.infer<typeof PLAN_TASK_SCHEMA>;

/** Validated version-1 joint spec and implementation plan draft. */
export type Draft = z.infer<typeof DRAFT_SCHEMA>;

/** One derived criterion-to-task verification coverage row. */
export type CoverageRow =
  | {
      criterionId: CriterionId;
      statement: string;
      taskId: TaskId;
      method: "check";
      checkId: string;
      verified: false;
    }
  | {
      criterionId: CriterionId;
      statement: string;
      taskId: TaskId;
      method: "manual";
      manual: ManualVerification;
      verified: false;
    };
