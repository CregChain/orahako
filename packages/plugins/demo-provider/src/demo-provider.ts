import {
  defineSchoolProvider,
  ProviderError,
  ProviderErrorCode,
  type AuthSlice,
  type AuthStatus,
  type Credential,
  type EvaluationSlice,
  type EvaluationTask,
  type ExamsSlice,
  type GradesSlice,
  type LoginStep1Input,
  type LoginStep1Result,
  type MfaChallenge,
  type MfaRequestInput,
  type MfaSubmitInput,
  type SchoolProvider,
  type SchoolScheduleSlice,
  type StudentProfileSlice,
  type TimetableSlice,
  type TrainingPlanSlice,
} from "@orahako/academic-sdk"
import {
  DEMO_CAPTCHA_SVG_DATA_URL,
  DEMO_GPA_SCALE,
  DEMO_GRADE_SCALE,
  DEMO_SCHOOL_ID,
} from "./constants"

export const DEMO_DEFAULT_USERNAME = "20260101"
export const DEMO_DEFAULT_PASSWORD = "demo"

type DemoDataModule = typeof import("./data")

export interface RestoredDemoSession {
  readonly authenticated: boolean
  readonly username?: string | null
}

export interface CreateDemoProviderOptions {
  readonly onLogout?: () => void
  readonly resolveRestoredSession?: () => RestoredDemoSession
}

export function createDemoProvider(options?: CreateDemoProviderOptions): SchoolProvider {
  let authenticated = false
  let explicitlyLoggedOut = false
  let currentUsername = DEMO_DEFAULT_USERNAME
  let pendingMfaUsername: string | null = null
  let dataPromise: Promise<DemoDataModule> | null = null
  let completedEvaluationGroups: Set<string> | null = null

  const loadData = (): Promise<DemoDataModule> => {
    dataPromise ??= import("./data")
    return dataPromise
  }

  const getCompletedEvaluationGroups = (data: DemoDataModule): Set<string> => {
    if (!completedEvaluationGroups) {
      completedEvaluationGroups = new Set<string>(
        data.DEMO_INITIAL_EVALUATION_TASKS.filter((task) => task.status === "ended").map(
          (task) => task.groupNo ?? task.wid
        )
      )
    }
    return completedEvaluationGroups
  }

  const completeLogin = (username: string): void => {
    authenticated = true
    explicitlyLoggedOut = false
    currentUsername = username.trim() || DEMO_DEFAULT_USERNAME
    pendingMfaUsername = null
  }

  const restoreSessionIfPresent = (): void => {
    if (authenticated || explicitlyLoggedOut) return
    const restored = options?.resolveRestoredSession?.()
    if (restored?.authenticated) {
      completeLogin(restored.username ?? DEMO_DEFAULT_USERNAME)
    }
  }

  const authSlice: AuthSlice = {
    async prepareLogin(): Promise<void> {},
    resetLoginSession(): void {
      pendingMfaUsername = null
    },
    async login(credential: Credential): Promise<void> {
      if (!credential.username.trim()) {
        throw new ProviderError(ProviderErrorCode.AUTH_INVALID_CREDENTIAL, "请输入学号")
      }
      completeLogin(credential.username)
    },
    async loginStep1(input: LoginStep1Input): Promise<LoginStep1Result> {
      const username = input.username.trim()
      if (!username) {
        throw new ProviderError(ProviderErrorCode.AUTH_INVALID_CREDENTIAL, "请输入学号")
      }
      const lowerPwd = input.password.trim().toLowerCase()
      if (lowerPwd === "captcha" && !input.captcha?.trim()) {
        throw new ProviderError(
          ProviderErrorCode.AUTH_CAPTCHA_REQUIRED,
          "演示模式：请输入任意验证码",
          undefined,
          undefined,
          { captchaUrl: DEMO_CAPTCHA_SVG_DATA_URL }
        )
      }
      if (lowerPwd === "mfa") {
        pendingMfaUsername = username
        return {
          authenticated: false,
          needsMfa: true,
          username,
          mfaMethods: [
            {
              id: "sms",
              kind: "code",
              label: "短信验证",
              requiresSend: true,
              cooldownSeconds: 120,
              defaultSelected: true,
            },
          ],
        }
      }
      completeLogin(username)
      return {
        authenticated: true,
        needsMfa: false,
        username,
        credential: "demo-session-token",
      }
    },
    async checkAuthStatus(): Promise<AuthStatus> {
      restoreSessionIfPresent()
      return { authenticated }
    },
    isAuthenticated(): boolean {
      return authenticated
    },
    getCaptchaUrl(): string {
      return DEMO_CAPTCHA_SVG_DATA_URL
    },
    async checkCaptchaNeeded(username: string): Promise<boolean> {
      return username.trim().toLowerCase() === "captcha"
    },
    async requestMfaCode(input: MfaRequestInput): Promise<MfaChallenge> {
      return {
        method: input.method,
        methodCode: "demo",
        mobileHint: "138****0101（演示模式：输入任意验证码即可）",
        username: input.username || pendingMfaUsername || currentUsername,
      }
    },
    async submitMfaCode(input: MfaSubmitInput): Promise<string> {
      if (!input.code.trim()) {
        throw new ProviderError(ProviderErrorCode.AUTH_INVALID_CREDENTIAL, "请输入验证码")
      }
      completeLogin(input.challenge.username || pendingMfaUsername || currentUsername)
      return "demo-session-token"
    },
  }

  const studentProfileSlice: StudentProfileSlice = {
    async getStudentInfo() {
      const data = await loadData()
      return data.buildDemoStudentInfo(currentUsername)
    },
  }

  const timetableSlice: TimetableSlice = {
    scheduleRules: {
      timeZone: "Asia/Shanghai",
      lunchAfter: 4,
      dinnerAfter: 8,
    },
    hasLabSchedule: true,
    async getSchedule() {
      const data = await loadData()
      return [...data.DEMO_COURSES]
    },
    async getUnscheduledCourses() {
      return []
    },
    async getClassPeriods() {
      const data = await loadData()
      return [...data.DEMO_CLASS_PERIODS]
    },
    async getTermCalendar() {
      const data = await loadData()
      return data.buildDemoTermCalendar()
    },
    async getCurrentWeek() {
      const data = await loadData()
      return data.buildDemoCurrentWeek()
    },
    async getCurrentWeekNumber() {
      const data = await loadData()
      return data.buildDemoCurrentWeek().week
    },
  }

  const gradesSlice: GradesSlice = {
    gradeScale: DEMO_GRADE_SCALE,
    gpaScale: DEMO_GPA_SCALE,
    async getGrades(options) {
      const data = await loadData()
      return data.DEMO_GRADES.filter((grade) => {
        if (options?.semester && grade.semester !== options.semester) return false
        if (options?.courseName && !grade.courseName.includes(options.courseName)) return false
        return true
      })
    },
    async getGPAStats() {
      const data = await loadData()
      return { ...data.DEMO_GPA_STATS }
    },
    async getGradeStatistics(options) {
      const data = await loadData()
      return data.buildDemoGradeStatistics(options?.courseCode)
    },
    async getGradeDistribution(options) {
      const data = await loadData()
      return data.buildDemoGradeDistribution(options?.courseCode)
    },
    async getGradeRanking(options) {
      const data = await loadData()
      return data.buildDemoGradeRanking(options?.courseCode)
    },
  }

  const examsSlice: ExamsSlice = {
    async getExams() {
      const data = await loadData()
      return data.buildDemoExams()
    },
  }

  const trainingPlanSlice: TrainingPlanSlice = {
    async getTrainingPlan() {
      const data = await loadData()
      return [...data.DEMO_TRAINING_PLANS]
    },
    async getAcademicCompletion() {
      const data = await loadData()
      return { ...data.DEMO_ACADEMIC_COMPLETION }
    },
    async recalculateAcademicCompletion() {
      const data = await loadData()
      return { ...data.DEMO_ACADEMIC_COMPLETION }
    },
    async getAcademicWarnings() {
      return []
    },
  }

  const evaluationSlice: EvaluationSlice = {
    async getEvaluationTypes() {
      const data = await loadData()
      return [...data.DEMO_EVALUATION_TYPES]
    },
    async getPendingEvaluations() {
      const data = await loadData()
      const completed = getCompletedEvaluationGroups(data)
      return data.DEMO_INITIAL_EVALUATION_TASKS.filter(
        (task) => !completed.has(task.groupNo ?? task.wid)
      )
    },
    async getEvaluationTasks(): Promise<EvaluationTask[]> {
      const data = await loadData()
      const completed = getCompletedEvaluationGroups(data)
      return data.DEMO_INITIAL_EVALUATION_TASKS.map((task) => ({
        ...task,
        status: completed.has(task.groupNo ?? task.wid) ? "ended" : "active",
      }))
    },
    async getEvaluationDetail(query) {
      const data = await loadData()
      return data.buildDemoEvaluationDetail(query.groupNo)
    },
    async submitEvaluation(input) {
      const data = await loadData()
      getCompletedEvaluationGroups(data).add(input.groupNo)
    },
  }

  const schoolScheduleSlice: SchoolScheduleSlice = {
    async getSchoolGradeYears() {
      const data = await loadData()
      return [...data.DEMO_GRADE_YEARS]
    },
    async getSchoolDepartments() {
      const data = await loadData()
      return [...data.DEMO_DEPARTMENTS]
    },
    async getSchoolMajors() {
      const data = await loadData()
      return [...data.DEMO_MAJORS]
    },
    async getSchoolClasses() {
      const data = await loadData()
      return [...data.DEMO_CLASSES]
    },
    async getSchoolClassSchedule() {
      const data = await loadData()
      return [...data.DEMO_COURSES]
    },
    async getSchoolCampuses() {
      const data = await loadData()
      return [...data.DEMO_CAMPUSES]
    },
    async getSchoolBuildings() {
      const data = await loadData()
      return [...data.DEMO_BUILDINGS]
    },
    async getSchoolClassrooms() {
      const data = await loadData()
      return [...data.DEMO_CLASSROOMS]
    },
    async getSchoolClassroomSchedule() {
      const data = await loadData()
      return data.DEMO_COURSES.slice(0, 4)
    },
  }

  return defineSchoolProvider({
    id: DEMO_SCHOOL_ID,
    name: "演示大学",
    timeZone: "Asia/Shanghai",
    slices: {
      auth: authSlice,
      studentProfile: studentProfileSlice,
      timetable: timetableSlice,
      grades: gradesSlice,
      exams: examsSlice,
      trainingPlan: trainingPlanSlice,
      evaluation: evaluationSlice,
      schoolSchedule: schoolScheduleSlice,
    },
    async initialize(): Promise<void> {
      restoreSessionIfPresent()
    },
    async reset(): Promise<void> {
      authenticated = false
      explicitlyLoggedOut = true
      pendingMfaUsername = null
      dataPromise = null
      completedEvaluationGroups = null
    },
    async logout(): Promise<void> {
      authenticated = false
      explicitlyLoggedOut = true
      pendingMfaUsername = null
      dataPromise = null
      completedEvaluationGroups = null
      options?.onLogout?.()
    },
    async dispose(): Promise<void> {
      dataPromise = null
      completedEvaluationGroups = null
    },
    async relogin(): Promise<boolean> {
      authenticated = true
      explicitlyLoggedOut = false
      return true
    },
  })
}
